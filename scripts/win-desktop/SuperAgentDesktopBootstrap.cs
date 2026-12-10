// SuperAgentDesktopBootstrap.cs — Single-file, SHA-256 cached self-extracting shell
// for the Super Agent desktop app (SuperAgent-v<version>.exe).
//
// Replaces electron-builder's `portable` target, which re-extracts the whole app to
// %TEMP%\<random>\ on every double-click (5-8s, and the files vanish when TEMP is
// cleaned). Instead the app is embedded once as a managed ZIP resource and extracted
// to a stable cache directory:
//
//   %LOCALAPPDATA%\SuperAgent\app\
//
// User data lives in %LOCALAPPDATA%\SuperAgent\data\ and \desktop\ and is NEVER touched.
//
// Launch flow:
//   1. Acquire the OS-wide mutex Local\SuperAgentDesktop_Bootstrap (short 200ms wait).
//      If another shell already holds it, a launch/extraction is already in progress
//      (prevents concurrent extraction from rapid double-clicks) — exit silently.
//   2. Fast path: if app\.payload-sha256 == BuildInfo.PayloadSha256 AND both
//      Super Agent.exe and resources\runtime\node.exe exist, launch immediately
//      (<0.2s) and forward CLI args, then exit.
//   3. First run / upgrade (payload fingerprint changed, even for two v0.1.0 builds):
//      - show a minimal dark borderless splash (pelican icon + version + progress),
//      - precisely stop any running app\Super Agent.exe / app\resources\runtime\node.exe
//        (match by full path — never kill unrelated node.exe),
//      - extract into app.staging on the same volume, then atomically swap into app\
//        (old app is moved aside first and restored on failure), write .payload-sha256,
//      - close the splash and launch the new Super Agent.exe.
//
// Build (in-box .NET Framework 4.x csc.exe, C# 5, no external deps, /target:winexe):
//   csc.exe /nologo /target:winexe /codepage:65001 /win32icon:icon.ico ^
//           /resource:payload.zip,SuperAgentDesktop.payload.zip ^
//           /out:SuperAgent-v<version>.exe ^
//           SuperAgentDesktopBootstrap.cs VersionInfo.cs ^
//           /r:System.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll ^
//           /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll ^
//           /r:System.Core.dll
//
// Kept C# 5 compatible (targets the in-box Framework64 csc.exe compiler).

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

internal static class Bootstrap
{
    private const string ResourceName = "SuperAgentDesktop.payload.zip";
    private const string MutexName = @"Local\SuperAgentDesktop_Bootstrap";
    private const string AppExeName = "Super Agent.exe";
    private const string StageDirName = "app.staging";
    private const string OldDirName = "app.old";
    private const string HashFileName = ".payload-sha256";

    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [STAThread]
    private static int Main(string[] args)
    {
        try { SetProcessDPIAware(); }
        catch { }

        try
        {
            Run(args);
            return 0;
        }
        catch (Exception ex)
        {
            MessageBox.Show(
                "Super Agent 启动失败：\n\n" + ex.Message,
                "Super Agent",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error);
            return 1;
        }
    }

    private static void Run(string[] args)
    {
        string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string appRoot = Path.Combine(localAppData, "SuperAgent");
        string appDir = Path.Combine(appRoot, "app");
        string stageDir = Path.Combine(appRoot, StageDirName);
        string oldDir = Path.Combine(appRoot, OldDirName);
        string appExe = Path.Combine(appDir, AppExeName);
        string nodeExe = Path.Combine(appDir, "resources", "runtime", "node.exe");
        string hashFile = Path.Combine(appDir, HashFileName);

        using (Mutex mutex = new Mutex(false, MutexName))
        {
            bool acquired;
            try { acquired = mutex.WaitOne(200); }
            catch (AbandonedMutexException) { acquired = true; }

            if (!acquired)
            {
                // Another shell instance is already extracting/launching; do not start a
                // second concurrent extraction from a rapid double-click.
                return;
            }

            try
            {
                // ---- Fast path: same payload already extracted, launch instantly. ----
                if (File.Exists(appExe) && File.Exists(nodeExe) && HashMatches(hashFile))
                {
                    Launch(appExe, appDir, args);
                    return;
                }

                // ---- First run or upgrade. ----
                bool isUpdate = Directory.Exists(appDir);
                Directory.CreateDirectory(appRoot);

                string statusText = isUpdate
                    ? "Updating to v" + BuildInfo.Version + "..."
                    : "Preparing Super Agent...";

                Exception failure = null;
                SplashForm form = null;
                try { form = new SplashForm(statusText); }
                catch { form = null; }

                if (form != null)
                {
                    // Force the handle so the worker can safely marshal Close() back.
                    try
                    {
                        if (form.Handle == IntPtr.Zero) form = null;
                    }
                    catch { form = null; }
                }

                if (form != null)
                {
                    Thread worker = new Thread(delegate()
                    {
                        try
                        {
                            KillRunningFromDir(appDir);
                            PrepareAndSwap(stageDir, oldDir, appDir);
                        }
                        catch (Exception ex)
                        {
                            failure = ex;
                        }
                        finally
                        {
                            try { form.BeginInvoke(new MethodInvoker(form.Close)); }
                            catch { }
                        }
                    });
                    worker.IsBackground = true;
                    worker.Start();

                    try { form.ShowDialog(); }
                    catch { }
                    if (worker.IsAlive) worker.Join(5000);
                }
                else
                {
                    // Splash could not be created — fall back to synchronous work.
                    KillRunningFromDir(appDir);
                    PrepareAndSwap(stageDir, oldDir, appDir);
                }

                if (failure != null)
                {
                    throw new InvalidOperationException("自解压失败：" + failure.Message, failure);
                }

                if (!File.Exists(appExe))
                {
                    throw new FileNotFoundException(
                        "解压完成但未找到 " + AppExeName + "，安装包可能不完整。请重新下载。");
                }

                Launch(appExe, appDir, args);
            }
            finally
            {
                try { mutex.ReleaseMutex(); }
                catch { }
            }
        }
    }

    // ----- fast-path hash check ----------------------------------------------

    private static bool HashMatches(string hashFile)
    {
        try
        {
            if (!File.Exists(hashFile)) return false;
            string existing = File.ReadAllText(hashFile).Trim();
            return string.Equals(existing, BuildInfo.PayloadSha256, StringComparison.OrdinalIgnoreCase);
        }
        catch { return false; }
    }

    // ----- staging extraction + atomic swap -----------------------------------

    private static void PrepareAndSwap(string stageDir, string oldDir, string appDir)
    {
        // Clear any leftovers from a previously interrupted run.
        DeleteDirectoryBestEffort(stageDir);
        DeleteDirectoryBestEffort(oldDir);

        Directory.CreateDirectory(stageDir);

        using (Stream payload = typeof(Bootstrap).Assembly.GetManifestResourceStream(ResourceName))
        {
            if (payload == null)
            {
                throw new InvalidDataException("安装包损坏：未找到内置数据（payload）。请重新下载。");
            }
            using (ZipArchive archive = new ZipArchive(payload, ZipArchiveMode.Read))
            {
                ExtractArchive(archive, stageDir);
            }
        }

        // Verify the staged tree before swapping it into place.
        string stagedExe = Path.Combine(stageDir, AppExeName);
        string stagedNode = Path.Combine(stageDir, "resources", "runtime", "node.exe");
        if (!File.Exists(stagedExe))
        {
            throw new FileNotFoundException(
                "解压完成但未找到 " + AppExeName + "，安装包可能不完整。请重新下载。");
        }
        if (!File.Exists(stagedNode))
        {
            throw new FileNotFoundException(
                "解压完成但未找到 resources\\runtime\\node.exe，安装包可能不完整。请重新下载。");
        }

        File.WriteAllText(
            Path.Combine(stageDir, HashFileName),
            BuildInfo.PayloadSha256,
            new UTF8Encoding(false));

        // Atomic-ish swap: move the current app aside (fast rename on the same volume),
        // move staging in, then drop the old tree. Restore the old tree on failure.
        bool movedOld = false;
        if (Directory.Exists(appDir))
        {
            try
            {
                Directory.Move(appDir, oldDir);
                movedOld = true;
            }
            catch
            {
                DeleteDirectoryWithRetry(appDir);
            }
        }

        try
        {
            Directory.Move(stageDir, appDir);
        }
        catch (Exception ex)
        {
            try { DeleteDirectoryBestEffort(stageDir); }
            catch { }
            if (movedOld)
            {
                try
                {
                    if (!Directory.Exists(appDir)) Directory.Move(oldDir, appDir);
                }
                catch { }
            }
            throw new InvalidOperationException("切换新版本失败：" + ex.Message, ex);
        }

        if (movedOld)
        {
            try { DeleteDirectoryBestEffort(oldDir); }
            catch { }
        }
    }

    // ----- stop running instances by exact path -------------------------------

    private static void KillRunningFromDir(string appDir)
    {
        string exeTarget = SafeFullPath(Path.Combine(appDir, AppExeName));
        string nodeTarget = SafeFullPath(Path.Combine(appDir, "resources", "runtime", "node.exe"));
        int self = 0;
        try { self = Process.GetCurrentProcess().Id; }
        catch { }

        List<int> killed = new List<int>();
        Process[] all;
        try { all = Process.GetProcesses(); }
        catch { return; }

        foreach (Process p in all)
        {
            try
            {
                if (p.Id == self) continue;
                string path;
                try { path = p.MainModule.FileName; }
                catch { continue; }
                if (string.IsNullOrEmpty(path)) continue;

                string full = SafeFullPath(path);
                if (PathEquals(full, exeTarget) || PathEquals(full, nodeTarget))
                {
                    try { p.Kill(); killed.Add(p.Id); }
                    catch { }
                }
            }
            catch { }
            finally { try { p.Dispose(); } catch { } }
        }

        if (killed.Count == 0) return;

        // Wait for the killed processes to release their file handles before we move
        // or delete the app directory.
        Stopwatch sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < 4000)
        {
            bool anyAlive = false;
            for (int i = 0; i < killed.Count; i++)
            {
                if (IsAlive(killed[i])) { anyAlive = true; break; }
            }
            if (!anyAlive) break;
            Thread.Sleep(100);
        }
        Thread.Sleep(300);
    }

    // ----- extraction ---------------------------------------------------------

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
                Directory.CreateDirectory(ForIo(parent));
            }

            using (Stream input = entry.Open())
            using (FileStream output = new FileStream(ForIo(dest), FileMode.Create, FileAccess.Write, FileShare.None))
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

    // ----- directory helpers --------------------------------------------------

    private static void DeleteDirectoryBestEffort(string dir)
    {
        try
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, true);
        }
        catch { }
    }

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

    // ----- launch -------------------------------------------------------------

    private static void Launch(string appExe, string workingDir, string[] args)
    {
        ProcessStartInfo psi = new ProcessStartInfo();
        psi.FileName = appExe;
        psi.Arguments = JoinArgs(args);
        psi.WorkingDirectory = workingDir;
        psi.UseShellExecute = false;
        Process.Start(psi);
    }

    private static string JoinArgs(string[] args)
    {
        if (args == null || args.Length == 0) return string.Empty;
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < args.Length; i++)
        {
            if (i > 0) sb.Append(' ');
            sb.Append(QuoteArg(args[i]));
        }
        return sb.ToString();
    }

    private static string QuoteArg(string a)
    {
        if (a == null) a = string.Empty;
        if (a.Length > 0 && a.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0) return a;

        StringBuilder sb = new StringBuilder();
        sb.Append('"');
        int backslashes = 0;
        for (int i = 0; i < a.Length; i++)
        {
            char c = a[i];
            if (c == '\\')
            {
                backslashes++;
            }
            else if (c == '"')
            {
                sb.Append('\\', backslashes * 2 + 1);
                sb.Append('"');
                backslashes = 0;
            }
            else
            {
                sb.Append('\\', backslashes);
                backslashes = 0;
                sb.Append(c);
            }
        }
        sb.Append('\\', backslashes * 2);
        sb.Append('"');
        return sb.ToString();
    }

    // ----- path helpers -------------------------------------------------------

    // Use the \\?\ extended-length prefix for very long paths so extraction still
    // works when the cache path (or an entry name) exceeds MAX_PATH.
    private static string ForIo(string path)
    {
        try
        {
            if (path.Length < 240) return path;
            if (path.StartsWith(@"\\?\", StringComparison.Ordinal)) return path;
            if (path.StartsWith(@"\\", StringComparison.Ordinal)) return @"\\?\UNC\" + path.Substring(2);
            return @"\\?\" + path;
        }
        catch { return path; }
    }

    private static string SafeFullPath(string path)
    {
        try { return Path.GetFullPath(path); }
        catch { return path; }
    }

    private static bool PathEquals(string a, string b)
    {
        if (string.IsNullOrEmpty(a) || string.IsNullOrEmpty(b)) return false;
        return string.Equals(
            a.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar),
            b.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar),
            StringComparison.OrdinalIgnoreCase);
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
}

// Minimal dark, borderless splash so the first-run / upgrade extraction (~2-3s) has
// immediate friendly feedback instead of a silent hang.
internal sealed class SplashForm : Form
{
    private readonly string _status;

    public SplashForm(string status)
    {
        _status = status;
        InitializeUi();
    }

    private void InitializeUi()
    {
        float s = GetScale();

        this.FormBorderStyle = FormBorderStyle.None;
        this.StartPosition = FormStartPosition.CenterScreen;
        this.ShowInTaskbar = false;
        this.TopMost = true;
        this.BackColor = Color.FromArgb(0x11, 0x12, 0x15);
        this.ClientSize = new Size(Scale(320, s), Scale(170, s));
        this.DoubleBuffered = true;

        int pad = Scale(18, s);
        int iconSize = Scale(40, s);
        int innerWidth = Scale(320, s) - pad * 2;

        PictureBox icon = new PictureBox();
        icon.SizeMode = PictureBoxSizeMode.Zoom;
        icon.BackColor = Color.Transparent;
        icon.Location = new Point(pad, pad);
        icon.Size = new Size(iconSize, iconSize);
        try
        {
            Icon appIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            if (appIcon != null) icon.Image = appIcon.ToBitmap();
        }
        catch { }
        this.Controls.Add(icon);

        Label title = new Label();
        title.AutoSize = false;
        title.BackColor = Color.Transparent;
        title.ForeColor = Color.FromArgb(0xE6, 0xE8, 0xEC);
        title.Font = new Font("Segoe UI", 12f, FontStyle.Bold, GraphicsUnit.Point);
        title.Text = "Super Agent v" + BuildInfo.Version;
        title.TextAlign = ContentAlignment.MiddleLeft;
        title.Location = new Point(pad + iconSize + Scale(12, s), pad);
        title.Size = new Size(innerWidth - iconSize - Scale(12, s), iconSize);
        this.Controls.Add(title);

        Label status = new Label();
        status.AutoSize = false;
        status.BackColor = Color.Transparent;
        status.ForeColor = Color.FromArgb(0x9A, 0xA0, 0xAA);
        status.Font = new Font("Segoe UI", 9f, FontStyle.Regular, GraphicsUnit.Point);
        status.Text = _status;
        status.TextAlign = ContentAlignment.MiddleLeft;
        status.Location = new Point(pad, pad + iconSize + Scale(20, s));
        status.Size = new Size(innerWidth, Scale(20, s));
        this.Controls.Add(status);

        ProgressBar bar = new ProgressBar();
        bar.Style = ProgressBarStyle.Marquee;
        bar.MarqueeAnimationSpeed = 30;
        bar.Location = new Point(pad, Scale(170, s) - pad - Scale(8, s));
        bar.Size = new Size(innerWidth, Scale(6, s));
        this.Controls.Add(bar);
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        float s = GetScale();
        int inset = (int)Math.Ceiling(s / 2f);
        using (Pen pen = new Pen(Color.FromArgb(0x24, 0x26, 0x2C), Math.Max(1f, s)))
        {
            e.Graphics.DrawRectangle(
                pen,
                inset,
                inset,
                this.ClientSize.Width - inset * 2 - 1,
                this.ClientSize.Height - inset * 2 - 1);
        }
    }

    private static int Scale(int value, float s)
    {
        return (int)Math.Round(value * s);
    }

    private static float GetScale()
    {
        try
        {
            using (Graphics g = Graphics.FromHwnd(IntPtr.Zero))
            {
                float s = g.DpiX / 96f;
                return s < 1f ? 1f : s;
            }
        }
        catch { return 1f; }
    }
}
