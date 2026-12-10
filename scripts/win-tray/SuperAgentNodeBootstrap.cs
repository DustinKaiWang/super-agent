// SuperAgentNodeBootstrap.cs — Single-file self-extracting launcher for Super Agent Node.
//
// The final dist\super-agent-node.exe is this bootstrap executable with a ZIP payload
// appended to the PE image, followed by a fixed 24-byte trailer:
//
//   [12B magic "SANODE_SFX01"] [8B payloadOffset (int64 LE)] [4B payloadHash (uint32 LE)]
//
// On launch it:
//   1. Reads the trailer from its own file (read-only shared open).
//   2. If %LOCALAPPDATA%\SuperAgentNode\app\.payload-hash already equals payloadHash and
//      SuperAgentNodeTray.exe exists, skips extraction and launches the tray instantly.
//   3. Otherwise (first run or newer .exe overwrite-upgrade): gracefully stops any running
//      tray + node.exe (exit event + POST /local/shutdown + taskkill /T /F fallback) so the
//      app\ files unlock, clears and re-extracts the payload, writes .payload-hash, then
//      launches app\SuperAgentNodeTray.exe.
//
// User data under %USERPROFILE%\super-agent-node\ is NEVER touched.
//
// Build (in-box .NET Framework compiler, no external deps):
//   csc.exe /nologo /target:winexe /codepage:65001 /win32icon:super-agent-node.ico ^
//           /out:bootstrap.exe SuperAgentNodeBootstrap.cs ^
//           /r:System.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll ^
//           /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll /r:System.Core.dll
//
// Kept C# 5 compatible.

using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

internal static class Bootstrap
{
    private const string Magic = "SANODE_SFX01";
    private const int TrailerSize = 24;
    private const string ExitEventName = @"Local\SuperAgentNodeTray_Exit";
    private const string TrayExeName = "SuperAgentNodeTray.exe";

    [STAThread]
    private static int Main(string[] args)
    {
        try
        {
            Run();
            return 0;
        }
        catch (Exception ex)
        {
            MessageBox.Show(
                "Super Agent Node 启动失败：\n\n" + ex.Message,
                "Super Agent Node",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error);
            return 1;
        }
    }

    private static void Run()
    {
        string self = Application.ExecutablePath;
        string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string appDir = Path.Combine(localAppData, "SuperAgentNode", "app");
        string trayPath = Path.Combine(appDir, TrayExeName);
        string hashFile = Path.Combine(appDir, ".payload-hash");
        string userDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "super-agent-node");
        string instanceFile = Path.Combine(userDir, "tray-instance.json");

        long payloadOffset;
        uint payloadHash;
        ReadTrailer(self, out payloadOffset, out payloadHash);
        string hashHex = payloadHash.ToString("X8");

        if (File.Exists(trayPath) && File.Exists(hashFile))
        {
            string existing = string.Empty;
            try { existing = File.ReadAllText(hashFile).Trim(); }
            catch { }
            if (string.Equals(existing, hashHex, StringComparison.OrdinalIgnoreCase))
            {
                LaunchTray(trayPath, appDir);
                return;
            }
        }

        // First run or payload changed (newer .exe overwrite-upgrade):
        // release the file locks held by any running tray/node before re-extracting.
        StopRunningInstance(instanceFile);

        if (Directory.Exists(appDir))
        {
            DeleteDirectoryWithRetry(appDir);
        }
        Directory.CreateDirectory(appDir);

        using (FileStream selfStream = new FileStream(self, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            long payloadLength = selfStream.Length - TrailerSize - payloadOffset;
            if (payloadOffset <= 0 || payloadLength <= 0)
            {
                throw new InvalidDataException("安装包损坏：未找到内置数据（payload）。请重新下载。");
            }

            try
            {
                using (SubStream segment = new SubStream(selfStream, payloadOffset, payloadLength))
                using (ZipArchive archive = new ZipArchive(segment, ZipArchiveMode.Read))
                {
                    ExtractArchive(archive, appDir);
                }
            }
            catch (Exception ex)
            {
                throw new InvalidOperationException("自解压失败：" + ex.Message, ex);
            }
        }

        if (!File.Exists(trayPath))
        {
            throw new FileNotFoundException(
                "解压完成但未找到 " + TrayExeName + "，安装包可能不完整。请重新下载。");
        }

        // Only mark this payload as extracted once the tree is verified complete.
        File.WriteAllText(hashFile, hashHex, new UTF8Encoding(false));

        LaunchTray(trayPath, appDir);
    }

    // ----- PE overlay trailer -------------------------------------------------

    private static void ReadTrailer(string path, out long offset, out uint hash)
    {
        using (FileStream fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            long length = fs.Length;
            if (length < TrailerSize)
            {
                throw new InvalidDataException("安装包损坏：文件过短。请重新下载。");
            }

            fs.Seek(length - TrailerSize, SeekOrigin.Begin);
            byte[] buffer = new byte[TrailerSize];
            int read = 0;
            while (read < TrailerSize)
            {
                int n = fs.Read(buffer, read, TrailerSize - read);
                if (n <= 0) break;
                read += n;
            }
            if (read < TrailerSize)
            {
                throw new InvalidDataException("安装包损坏：读取尾部失败。请重新下载。");
            }

            string magic = Encoding.ASCII.GetString(buffer, 0, 12);
            if (!string.Equals(magic, Magic, StringComparison.Ordinal))
            {
                throw new InvalidDataException("安装包损坏：未找到内置数据（payload）。请重新下载。");
            }

            offset = BitConverter.ToInt64(buffer, 12);
            hash = BitConverter.ToUInt32(buffer, 20);

            if (offset <= 0 || offset > length - TrailerSize)
            {
                throw new InvalidDataException("安装包损坏：数据偏移非法。请重新下载。");
            }
        }
    }

    // ----- existing instance shutdown ----------------------------------------

    private static void StopRunningInstance(string instanceFile)
    {
        int trayPid = 0;
        int nodePid = 0;
        int port = 0;
        try
        {
            if (File.Exists(instanceFile))
            {
                string text = File.ReadAllText(instanceFile);
                trayPid = ReadInt(text, "trayPid");
                nodePid = ReadInt(text, "nodePid");
                port = ReadInt(text, "port");
            }
        }
        catch { }

        bool trayAlive = IsAlive(trayPid);
        bool nodeAlive = IsAlive(nodePid);

        if (trayAlive)
        {
            SignalTrayExit();
        }
        if (port > 0)
        {
            RequestShutdown(port);
        }
        if (trayAlive)
        {
            WaitExit(trayPid, 3000);
        }
        if (IsAlive(trayPid)) KillTree(trayPid);
        if (IsAlive(nodePid)) KillTree(nodePid);

        if (trayAlive || nodeAlive)
        {
            Thread.Sleep(400);
        }
    }

    private static void SignalTrayExit()
    {
        try
        {
            using (EventWaitHandle ev = EventWaitHandle.OpenExisting(ExitEventName))
            {
                ev.Set();
            }
        }
        catch { }
    }

    private static void RequestShutdown(int port)
    {
        try
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(
                "http://127.0.0.1:" + port + "/local/shutdown");
            req.Method = "POST";
            req.Timeout = 2500;
            req.ReadWriteTimeout = 2500;
            req.ContentLength = 0;
            using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
            {
                resp.Close();
            }
        }
        catch { }
    }

    // ----- extraction ---------------------------------------------------------

    private static void DeleteDirectoryWithRetry(string dir)
    {
        for (int attempt = 0; attempt < 6; attempt++)
        {
            try
            {
                Directory.Delete(dir, true);
                return;
            }
            catch
            {
                if (attempt == 5) throw;
                Thread.Sleep(300);
            }
        }
    }

    private static void ExtractArchive(ZipArchive archive, string targetDir)
    {
        string root = Path.GetFullPath(targetDir);
        string rootPrefix = root.EndsWith(Path.DirectorySeparatorChar.ToString(), StringComparison.Ordinal)
            ? root
            : root + Path.DirectorySeparatorChar;

        foreach (ZipArchiveEntry entry in archive.Entries)
        {
            string name = entry.FullName
                .Replace('/', Path.DirectorySeparatorChar)
                .Replace('\\', Path.DirectorySeparatorChar);
            if (name.Length == 0) continue;
            if (name.EndsWith(Path.DirectorySeparatorChar.ToString(), StringComparison.Ordinal)) continue;

            string dest = Path.GetFullPath(Path.Combine(root, name));
            if (!dest.StartsWith(rootPrefix, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidDataException("安装包损坏：包含非法路径 " + entry.FullName);
            }

            string parent = Path.GetDirectoryName(dest);
            if (!string.IsNullOrEmpty(parent))
            {
                Directory.CreateDirectory(parent);
            }

            using (Stream input = entry.Open())
            using (FileStream output = new FileStream(dest, FileMode.Create, FileAccess.Write, FileShare.None))
            {
                byte[] buffer = new byte[81920];
                int n;
                while ((n = input.Read(buffer, 0, buffer.Length)) > 0)
                {
                    output.Write(buffer, 0, n);
                }
            }
        }
    }

    // ----- launch -------------------------------------------------------------

    private static void LaunchTray(string trayPath, string workingDir)
    {
        ProcessStartInfo psi = new ProcessStartInfo();
        psi.FileName = trayPath;
        psi.WorkingDirectory = workingDir;
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.WindowStyle = ProcessWindowStyle.Hidden;
        Process.Start(psi);
    }

    // ----- process helpers ----------------------------------------------------

    private static void KillTree(int pid)
    {
        if (pid <= 0) return;
        try
        {
            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = "taskkill";
            psi.Arguments = "/PID " + pid + " /T /F";
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            using (Process p = Process.Start(psi))
            {
                if (p == null) return;
                p.StandardOutput.ReadToEnd();
                p.StandardError.ReadToEnd();
                p.WaitForExit(5000);
            }
        }
        catch { }
    }

    private static bool IsAlive(int pid)
    {
        if (pid <= 0) return false;
        try
        {
            using (Process p = Process.GetProcessById(pid))
            {
                return !p.HasExited;
            }
        }
        catch { return false; }
    }

    private static void WaitExit(int pid, int timeoutMs)
    {
        Stopwatch sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < timeoutMs)
        {
            if (!IsAlive(pid)) return;
            Thread.Sleep(100);
        }
    }

    private static int ReadInt(string json, string key)
    {
        Match m = Regex.Match(json, "\"" + Regex.Escape(key) + "\"\\s*:\\s*(\\d+)");
        int value;
        if (m.Success && int.TryParse(m.Groups[1].Value, out value)) return value;
        return 0;
    }
}

// Read-only, seekable view over a segment of an existing FileStream.
// ZipArchive requires a seekable stream; this avoids copying the payload to memory.
internal sealed class SubStream : Stream
{
    private readonly Stream _inner;
    private readonly long _start;
    private readonly long _length;
    private long _position;

    public SubStream(Stream inner, long start, long length)
    {
        _inner = inner;
        _start = start;
        _length = length;
        _position = 0;
    }

    public override bool CanRead { get { return true; } }
    public override bool CanSeek { get { return true; } }
    public override bool CanWrite { get { return false; } }
    public override long Length { get { return _length; } }

    public override long Position
    {
        get { return _position; }
        set
        {
            if (value < 0 || value > _length) throw new ArgumentOutOfRangeException("value");
            _position = value;
        }
    }

    public override int Read(byte[] buffer, int offset, int count)
    {
        long remaining = _length - _position;
        if (remaining <= 0) return 0;
        int toRead = (int)Math.Min(count, remaining);
        _inner.Position = _start + _position;
        int read = _inner.Read(buffer, offset, toRead);
        _position += read;
        return read;
    }

    public override long Seek(long offset, SeekOrigin origin)
    {
        long target;
        if (origin == SeekOrigin.Begin) target = offset;
        else if (origin == SeekOrigin.Current) target = _position + offset;
        else target = _length + offset;

        if (target < 0 || target > _length) throw new ArgumentOutOfRangeException("offset");
        _position = target;
        return _position;
    }

    public override void Flush() { }

    public override void SetLength(long value)
    {
        throw new NotSupportedException();
    }

    public override void Write(byte[] buffer, int offset, int count)
    {
        throw new NotSupportedException();
    }
}
