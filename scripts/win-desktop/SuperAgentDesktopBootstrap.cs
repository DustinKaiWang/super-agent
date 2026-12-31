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
using System.ComponentModel;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32.SafeHandles;

[assembly: System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.7.2")]

internal static class Bootstrap
{
    private const string ResourceName = "SuperAgentDesktop.payload.zip";
    private const string MutexName = @"Local\SuperAgentDesktop_Bootstrap";
    private const string AppExeName = "Super Agent.exe";
    private const string StageDirName = "app.staging";
    private const string OldDirName = "app.old";
    private const string HashFileName = ".payload-sha256";
    private const long MaxLogBytes = 128 * 1024;

    private static readonly object LogLock = new object();
    private static readonly Stopwatch BootTimer = Stopwatch.StartNew();

    private const int LongPathThreshold = 248;
    private const uint GENERIC_WRITE = 0x40000000;
    private const uint FILE_SHARE_NONE = 0x00000000;
    private const uint CREATE_ALWAYS = 2;
    private const uint FILE_ATTRIBUTE_NORMAL = 0x00000080;
    private const uint FILE_ATTRIBUTE_DIRECTORY = 0x00000010;
    private const uint FILE_ATTRIBUTE_READONLY = 0x00000001;
    private const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400;
    private const uint INVALID_FILE_ATTRIBUTES = 0xFFFFFFFF;
    private const int ERROR_FILE_NOT_FOUND = 2;
    private const int ERROR_PATH_NOT_FOUND = 3;
    private const int ERROR_NO_MORE_FILES = 18;
    private const int ERROR_ALREADY_EXISTS = 183;
    private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WIN32_FIND_DATA
    {
        public uint dwFileAttributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME ftCreationTime;
        public System.Runtime.InteropServices.ComTypes.FILETIME ftLastAccessTime;
        public System.Runtime.InteropServices.ComTypes.FILETIME ftLastWriteTime;
        public uint nFileSizeHigh;
        public uint nFileSizeLow;
        public uint dwReserved0;
        public uint dwReserved1;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string cFileName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)]
        public string cAlternateFileName;
    }

    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateDirectoryW(string lpPathName, IntPtr lpSecurityAttributes);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(
        string lpFileName,
        uint dwDesiredAccess,
        uint dwShareMode,
        IntPtr lpSecurityAttributes,
        uint dwCreationDisposition,
        uint dwFlagsAndAttributes,
        IntPtr hTemplateFile);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFileAttributesW(string lpFileName);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool SetFileAttributesW(string lpFileName, uint dwFileAttributes);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool DeleteFileW(string lpFileName);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool RemoveDirectoryW(string lpPathName);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr FindFirstFileW(string lpFileName, out WIN32_FIND_DATA lpFindFileData);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool FindNextFileW(IntPtr hFindFile, out WIN32_FIND_DATA lpFindFileData);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool FindClose(IntPtr hFindFile);

    [STAThread]
    private static int Main(string[] args)
    {
        ConfigureLongPathSwitches();

        try { SetProcessDPIAware(); }
        catch { }

        try
        {
            Run(args);
            return 0;
        }
        catch (Exception ex)
        {
            LogEvent("fatal: " + ex.Message);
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
        LogEvent("start");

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
                    LogEvent("fast-path");
                    Launch(appExe, appDir, args);
                    LogEvent("launched");
                    return;
                }

                // ---- First run or upgrade. ----
                bool isUpdate = Directory.Exists(appDir);
                Directory.CreateDirectory(appRoot);

                string statusText = isUpdate
                    ? "Updating to v" + BuildInfo.Version + "..."
                    : "Preparing Super Agent...";

                Exception failure = null;
                bool movedOld = false;
                SplashForm form = null;
                try { form = new SplashForm(statusText); }
                catch { form = null; }

                if (form != null)
                {
                    Thread worker = null;
                    form.Shown += delegate(object sender, EventArgs e)
                    {
                        LogEvent("splash-shown");
                        worker = new Thread(delegate()
                        {
                            try
                            {
                                KillRunningFromDir(appDir);
                                movedOld = PrepareAndSwap(
                                    stageDir,
                                    oldDir,
                                    appDir,
                                    delegate(int pct) { form.SetProgress(pct); },
                                    delegate(string text) { form.SetStatusOverride(text); });
                            }
                            catch (Exception ex)
                            {
                                failure = ex;
                            }
                            finally
                            {
                                form.MarkWorkDone();
                            }
                        });
                        worker.IsBackground = true;
                        worker.Start();
                    };

                    try
                    {
                        Application.Run(form);
                    }
                    finally
                    {
                        LogEvent("splash-closed");
                        if (worker != null && worker.IsAlive) worker.Join(5000);
                        try { form.Dispose(); }
                        catch { }
                    }
                }
                else
                {
                    // Splash could not be created — fall back to synchronous work.
                    KillRunningFromDir(appDir);
                    movedOld = PrepareAndSwap(stageDir, oldDir, appDir, null, null);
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
                LogEvent("launched");

                // Deferred cleanup of the previous app tree after the new process is
                // already launched, avoiding a 15-30s stall before the window opens.
                if (movedOld)
                {
                    DeleteDirectoryBestEffort(oldDir);
                    LogEvent("old-cleanup-done");
                }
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

    private static bool PrepareAndSwap(
        string stageDir,
        string oldDir,
        string appDir,
        Action<int> onProgress,
        Action<string> onStatus)
    {
        // Clear any leftovers from a previously interrupted run.
        DeleteDirectoryBestEffort(stageDir);
        DeleteDirectoryBestEffort(oldDir);

        Directory.CreateDirectory(stageDir);

        LogEvent("extract-start");
        using (Stream payload = typeof(Bootstrap).Assembly.GetManifestResourceStream(ResourceName))
        {
            if (payload == null)
            {
                throw new InvalidDataException("安装包损坏：未找到内置数据（payload）。请重新下载。");
            }
            using (ZipArchive archive = new ZipArchive(payload, ZipArchiveMode.Read))
            {
                ExtractArchive(archive, stageDir, onProgress);
            }
        }
        LogEvent("extract-done");

        if (onProgress != null) onProgress(100);
        if (onStatus != null) onStatus("Launching Super Agent...");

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
        // then move staging in. Restore the old tree on failure. The caller deletes oldDir
        // after Launch() so the splash closes and the new app starts without waiting.
        // Never fall back to deleting appDir in place if the move fails, so a locked old
        // installation stays intact instead of being wiped into a broken shell.
        bool movedOld = false;
        if (Directory.Exists(appDir))
        {
            Exception lastMoveEx = null;
            for (int attempt = 0; attempt < 5; attempt++)
            {
                if (attempt > 0)
                {
                    KillRunningFromDir(appDir);
                    Thread.Sleep(400);
                }
                try
                {
                    Directory.Move(appDir, oldDir);
                    movedOld = true;
                    lastMoveEx = null;
                    break;
                }
                catch (Exception ex)
                {
                    lastMoveEx = ex;
                }
            }

            if (!movedOld)
            {
                DeleteDirectoryBestEffort(stageDir);
                string detail = lastMoveEx != null ? lastMoveEx.Message : "未知错误";
                throw new IOException(
                    "无法替换旧版本目录（仍有进程占用 " + appDir + "）：" + detail + "。旧版本已保留完好，请关闭残留的 Super Agent / 终端进程后重试。",
                    lastMoveEx);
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

        LogEvent("swap-done");
        return movedOld;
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
                    if (KillProcessTree(p.Id))
                    {
                        killed.Add(p.Id);
                    }
                    else
                    {
                        try { p.Kill(); killed.Add(p.Id); }
                        catch { }
                    }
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

    private static bool KillProcessTree(int pid)
    {
        if (pid <= 0) return false;
        try
        {
            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = "taskkill";
            psi.Arguments = "/PID " + pid + " /T /F";
            psi.CreateNoWindow = true;
            psi.UseShellExecute = false;
            psi.WindowStyle = ProcessWindowStyle.Hidden;
            using (Process tk = Process.Start(psi))
            {
                if (tk == null) return false;
                bool exited = tk.WaitForExit(3000);
                if (!exited)
                {
                    try { tk.Kill(); }
                    catch { }
                    return false;
                }
                return tk.ExitCode == 0;
            }
        }
        catch
        {
            return false;
        }
    }

    // ----- extraction ---------------------------------------------------------

    private sealed class ZipEntryTarget
    {
        public readonly ZipArchiveEntry Entry;
        public readonly string Dest;

        public ZipEntryTarget(ZipArchiveEntry entry, string dest)
        {
            this.Entry = entry;
            this.Dest = dest;
        }
    }

    private static void ExtractArchive(ZipArchive archive, string targetDir, Action<int> onProgress)
    {
        string root = Path.GetFullPath(targetDir).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        string rootPrefix = root + @"\";

        List<ZipEntryTarget> targets = new List<ZipEntryTarget>();
        long totalBytes = 0;

        foreach (ZipArchiveEntry entry in archive.Entries)
        {
            string relative = NormalizeZipEntryPath(entry.FullName);
            if (relative == null) continue;

            string dest = rootPrefix + relative;
            if (!dest.StartsWith(rootPrefix, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidDataException("安装包损坏：包含非法路径 " + entry.FullName);
            }

            targets.Add(new ZipEntryTarget(entry, dest));
            try
            {
                if (entry.Length > 0) totalBytes += entry.Length;
            }
            catch { }
        }

        long extractedBytes = 0;
        int extractedEntries = 0;
        int lastPct = -1;
        byte[] buffer = new byte[81920];

        for (int i = 0; i < targets.Count; i++)
        {
            ZipEntryTarget target = targets[i];
            int lastSlash = target.Dest.LastIndexOf('\\');
            if (lastSlash > 0)
            {
                string parent = target.Dest.Substring(0, lastSlash);
                EnsureDirectory(parent);
            }

            using (Stream input = target.Entry.Open())
            using (FileStream output = OpenWriteStream(target.Dest))
            {
                int n;
                while ((n = input.Read(buffer, 0, buffer.Length)) > 0)
                {
                    output.Write(buffer, 0, n);
                    extractedBytes += n;
                    if (onProgress != null && totalBytes > 0)
                    {
                        int pct = (int)((extractedBytes * 100L) / totalBytes);
                        if (pct > 100) pct = 100;
                        if (pct != lastPct)
                        {
                            lastPct = pct;
                            onProgress(pct);
                        }
                    }
                }
            }

            extractedEntries++;
            if (onProgress != null && totalBytes == 0 && targets.Count > 0)
            {
                int pct = (int)((extractedEntries * 100L) / targets.Count);
                if (pct > 100) pct = 100;
                if (pct != lastPct)
                {
                    lastPct = pct;
                    onProgress(pct);
                }
            }
        }

        if (onProgress != null && lastPct != 100)
        {
            onProgress(100);
        }
    }

    // ----- directory helpers --------------------------------------------------

    private static void DeleteDirectoryBestEffort(string dir)
    {
        try
        {
            DeleteTree(dir);
        }
        catch { }
    }

    private static void DeleteTree(string dir)
    {
        if (string.IsNullOrEmpty(dir)) return;
        string full = dir.TrimEnd('\\');
        if (full.Length == 0) return;

        string ext = ToExtendedPath(full);
        uint attrs = GetFileAttributesW(ext);
        if (attrs == INVALID_FILE_ATTRIBUTES)
        {
            int err = Marshal.GetLastWin32Error();
            if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) return;
            throw new IOException("无法访问目录 (" + err + "): " + full, new Win32Exception(err));
        }

        if ((attrs & FILE_ATTRIBUTE_DIRECTORY) == 0)
        {
            if ((attrs & FILE_ATTRIBUTE_READONLY) != 0)
            {
                SetFileAttributesW(ext, attrs & ~FILE_ATTRIBUTE_READONLY);
            }
            if (!DeleteFileW(ext))
            {
                int err = Marshal.GetLastWin32Error();
                throw new IOException("删除文件失败 (" + err + "): " + full, new Win32Exception(err));
            }
            return;
        }

        // Do not recurse into reparse points (symlinks/junctions) — remove the link itself.
        if ((attrs & FILE_ATTRIBUTE_REPARSE_POINT) == 0)
        {
            WIN32_FIND_DATA findData;
            IntPtr findHandle = FindFirstFileW(ext + @"\*", out findData);
            if (findHandle != INVALID_HANDLE_VALUE)
            {
                try
                {
                    do
                    {
                        string name = findData.cFileName;
                        if (name == "." || name == "..") continue;
                        string child = full + @"\" + name;
                        if ((findData.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0)
                        {
                            DeleteTree(child);
                        }
                        else
                        {
                            string childExt = ToExtendedPath(child);
                            if ((findData.dwFileAttributes & FILE_ATTRIBUTE_READONLY) != 0)
                            {
                                SetFileAttributesW(childExt, findData.dwFileAttributes & ~FILE_ATTRIBUTE_READONLY);
                            }
                            if (!DeleteFileW(childExt))
                            {
                                int err = Marshal.GetLastWin32Error();
                                throw new IOException("删除文件失败 (" + err + "): " + child, new Win32Exception(err));
                            }
                        }
                    } while (FindNextFileW(findHandle, out findData));
                }
                finally
                {
                    FindClose(findHandle);
                }
            }
            else
            {
                int err = Marshal.GetLastWin32Error();
                if (err != ERROR_FILE_NOT_FOUND && err != ERROR_NO_MORE_FILES)
                {
                    throw new IOException("枚举目录失败 (" + err + "): " + full, new Win32Exception(err));
                }
            }
        }

        if ((attrs & FILE_ATTRIBUTE_READONLY) != 0)
        {
            SetFileAttributesW(ext, attrs & ~FILE_ATTRIBUTE_READONLY);
        }
        if (!RemoveDirectoryW(ext))
        {
            int err = Marshal.GetLastWin32Error();
            throw new IOException("删除目录失败 (" + err + "): " + full, new Win32Exception(err));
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

    // Opt out of .NET 4.x legacy path handling early via reflection so it stays safe on 4.5-4.8.
    private static void ConfigureLongPathSwitches()
    {
        try
        {
            Type appContext = Type.GetType("System.AppContext", false);
            if (appContext == null) return;
            MethodInfo setSwitch = appContext.GetMethod("SetSwitch", new Type[] { typeof(string), typeof(bool) });
            if (setSwitch == null) return;
            setSwitch.Invoke(null, new object[] { "Switch.System.IO.UseLegacyPathHandling", false });
            setSwitch.Invoke(null, new object[] { "Switch.System.IO.BlockLongPaths", false });
        }
        catch { }
    }

    private static string NormalizeZipEntryPath(string entryFullName)
    {
        if (string.IsNullOrEmpty(entryFullName)) return null;

        for (int i = 0; i < entryFullName.Length; i++)
        {
            if (entryFullName[i] < 32)
            {
                throw new InvalidDataException("安装包损坏：包含控制字符路径 " + entryFullName);
            }
        }

        string normalized = entryFullName.Replace('/', '\\');
        if (normalized.EndsWith(@"\", StringComparison.Ordinal)) return null;

        if (normalized.StartsWith(@"\", StringComparison.Ordinal) || normalized.IndexOf(':') >= 0)
        {
            throw new InvalidDataException("安装包损坏：包含非法路径 " + entryFullName);
        }

        string[] rawParts = normalized.Split('\\');
        List<string> parts = new List<string>(rawParts.Length);
        for (int i = 0; i < rawParts.Length; i++)
        {
            string part = rawParts[i];
            if (part.Length == 0 || part == ".") continue;
            if (part == "..")
            {
                throw new InvalidDataException("安装包损坏：包含非法路径 " + entryFullName);
            }
            parts.Add(part);
        }

        if (parts.Count == 0) return null;
        return string.Join(@"\", parts.ToArray());
    }

    private static string ToExtendedPath(string path)
    {
        if (path.StartsWith(@"\\?\", StringComparison.Ordinal)) return path;
        if (path.StartsWith(@"\\", StringComparison.Ordinal)) return @"\\?\UNC\" + path.Substring(2);
        return @"\\?\" + path;
    }

    private static void EnsureDirectory(string dir)
    {
        if (string.IsNullOrEmpty(dir)) return;
        if (dir.Length < LongPathThreshold)
        {
            Directory.CreateDirectory(dir);
            return;
        }
        EnsureDirectoryLong(dir);
    }

    private static void EnsureDirectoryLong(string dir)
    {
        string normalized = dir.TrimEnd('\\');
        if (normalized.Length == 0) return;

        int startIndex = 0;
        if (normalized.Length >= 3 && normalized[1] == ':' && normalized[2] == '\\')
        {
            startIndex = 3;
        }
        else if (normalized.StartsWith(@"\\", StringComparison.Ordinal))
        {
            int slash1 = normalized.IndexOf('\\', 2);
            if (slash1 < 0) return;
            int slash2 = normalized.IndexOf('\\', slash1 + 1);
            if (slash2 < 0) return;
            startIndex = slash2 + 1;
        }

        int pos = startIndex;
        while (pos <= normalized.Length)
        {
            int next = normalized.IndexOf('\\', pos);
            string current = next < 0 ? normalized : normalized.Substring(0, next);
            if (current.Length > 0)
            {
                string ext = ToExtendedPath(current);
                if (!CreateDirectoryW(ext, IntPtr.Zero))
                {
                    int err = Marshal.GetLastWin32Error();
                    if (err != ERROR_ALREADY_EXISTS)
                    {
                        throw new IOException("创建目录失败 (" + err + "): " + current, new Win32Exception(err));
                    }
                    uint attrs = GetFileAttributesW(ext);
                    if (attrs == INVALID_FILE_ATTRIBUTES || (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0)
                    {
                        throw new IOException("目标路径不是目录: " + current);
                    }
                }
            }
            if (next < 0) break;
            pos = next + 1;
        }
    }

    private static FileStream OpenWriteStream(string dest)
    {
        if (dest.Length < LongPathThreshold)
        {
            return new FileStream(dest, FileMode.Create, FileAccess.Write, FileShare.None);
        }

        string ext = ToExtendedPath(dest);
        SafeFileHandle handle = CreateFileW(
            ext,
            GENERIC_WRITE,
            FILE_SHARE_NONE,
            IntPtr.Zero,
            CREATE_ALWAYS,
            FILE_ATTRIBUTE_NORMAL,
            IntPtr.Zero);
        if (handle.IsInvalid)
        {
            int err = Marshal.GetLastWin32Error();
            handle.Dispose();
            throw new IOException("创建文件失败 (" + err + "): " + dest, new Win32Exception(err));
        }
        return new FileStream(handle, FileAccess.Write);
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

    private static void LogEvent(string message)
    {
        try
        {
            string appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
            if (string.IsNullOrEmpty(appData)) return;
            string logDir = Path.Combine(appData, "SuperAgent", "desktop", "logs");
            string logPath = Path.Combine(logDir, "bootstrap.log");
            string line = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
                + " [+" + BootTimer.ElapsedMilliseconds + "ms] "
                + message
                + Environment.NewLine;

            lock (LogLock)
            {
                if (!Directory.Exists(logDir))
                {
                    Directory.CreateDirectory(logDir);
                }
                if (File.Exists(logPath))
                {
                    FileInfo info = new FileInfo(logPath);
                    if (info.Length > MaxLogBytes)
                    {
                        File.WriteAllText(logPath, string.Empty, new UTF8Encoding(false));
                    }
                }
                File.AppendAllText(logPath, line, new UTF8Encoding(false));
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
}

// Minimal dark, borderless splash so the first-run / upgrade extraction (~2-3s) has
// immediate friendly feedback instead of a silent hang.
internal sealed class SplashForm : Form
{
    private static readonly Color BorderColor = Color.FromArgb(0x24, 0x26, 0x2C);
    private static readonly Color ProgressTrackColor = Color.FromArgb(0x24, 0x26, 0x2C);
    private static readonly Color ProgressFillColor = Color.FromArgb(0x38, 0xBD, 0xF8);

    private readonly string _baseStatus;
    private volatile int _progressPercent;
    private volatile string _statusOverride;
    private volatile bool _workDone;
    private bool _closing;
    private int _displayedPercent;
    private string _displayedStatus;
    private Rectangle _progressRect;
    private Label _statusLabel;
    private System.Windows.Forms.Timer _timer;
    private Bitmap _iconImage;
    private Font _titleFont;
    private Font _statusFont;

    public SplashForm(string status)
    {
        _baseStatus = status;
        _displayedStatus = status;
        InitializeUi();
    }

    public void SetProgress(int percent)
    {
        if (percent < 0) percent = 0;
        if (percent > 100) percent = 100;
        _progressPercent = percent;
    }

    public void SetStatusOverride(string status)
    {
        _statusOverride = status;
    }

    public void MarkWorkDone()
    {
        _workDone = true;
        try
        {
            if (this.IsHandleCreated && !this.IsDisposed)
            {
                this.BeginInvoke(new MethodInvoker(FinishAndClose));
            }
        }
        catch { }
    }

    private void FinishAndClose()
    {
        if (_closing || this.IsDisposed) return;
        _closing = true;
        if (_timer != null)
        {
            try { _timer.Stop(); }
            catch { }
        }
        try { this.Close(); }
        catch { }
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
            using (Icon appIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath))
            {
                if (appIcon != null)
                {
                    _iconImage = appIcon.ToBitmap();
                    icon.Image = _iconImage;
                }
            }
        }
        catch { }
        this.Controls.Add(icon);

        _titleFont = new Font("Segoe UI", 12f, FontStyle.Bold, GraphicsUnit.Point);
        Label title = new Label();
        title.AutoSize = false;
        title.BackColor = Color.Transparent;
        title.ForeColor = Color.FromArgb(0xE6, 0xE8, 0xEC);
        title.Font = _titleFont;
        title.Text = "Super Agent v" + BuildInfo.Version;
        title.TextAlign = ContentAlignment.MiddleLeft;
        title.Location = new Point(pad + iconSize + Scale(12, s), pad);
        title.Size = new Size(innerWidth - iconSize - Scale(12, s), iconSize);
        this.Controls.Add(title);

        _statusFont = new Font("Segoe UI", 9f, FontStyle.Regular, GraphicsUnit.Point);
        _statusLabel = new Label();
        _statusLabel.AutoSize = false;
        _statusLabel.BackColor = Color.Transparent;
        _statusLabel.ForeColor = Color.FromArgb(0x9A, 0xA0, 0xAA);
        _statusLabel.Font = _statusFont;
        _statusLabel.Text = _baseStatus;
        _statusLabel.TextAlign = ContentAlignment.MiddleLeft;
        _statusLabel.Location = new Point(pad, pad + iconSize + Scale(20, s));
        _statusLabel.Size = new Size(innerWidth, Scale(20, s));
        this.Controls.Add(_statusLabel);

        _progressRect = new Rectangle(pad, Scale(170, s) - pad - Scale(8, s), innerWidth, Scale(6, s));

        _timer = new System.Windows.Forms.Timer();
        _timer.Interval = 100;
        _timer.Tick += OnTimerTick;
    }

    protected override void OnShown(EventArgs e)
    {
        if (_timer != null && !_closing)
        {
            _timer.Start();
        }
        base.OnShown(e);
    }

    private void OnTimerTick(object sender, EventArgs e)
    {
        int pct = _progressPercent;
        string overrideText = _statusOverride;
        string nextStatus = overrideText != null
            ? overrideText
            : (pct > 0 ? _baseStatus + " " + pct + "%" : _baseStatus);

        if (_statusLabel != null && !string.Equals(_displayedStatus, nextStatus, StringComparison.Ordinal))
        {
            _displayedStatus = nextStatus;
            _statusLabel.Text = nextStatus;
        }

        if (pct != _displayedPercent)
        {
            _displayedPercent = pct;
            this.Invalidate(_progressRect);
        }

        if (_workDone)
        {
            FinishAndClose();
        }
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        float s = GetScale();
        int inset = (int)Math.Ceiling(s / 2f);
        using (Pen pen = new Pen(BorderColor, Math.Max(1f, s)))
        {
            e.Graphics.DrawRectangle(
                pen,
                inset,
                inset,
                this.ClientSize.Width - inset * 2 - 1,
                this.ClientSize.Height - inset * 2 - 1);
        }

        using (SolidBrush trackBrush = new SolidBrush(ProgressTrackColor))
        {
            e.Graphics.FillRectangle(trackBrush, _progressRect);
        }

        int pct = _progressPercent;
        if (pct > 0)
        {
            int fillWidth = (int)Math.Round(_progressRect.Width * (pct / 100.0));
            if (fillWidth > _progressRect.Width) fillWidth = _progressRect.Width;
            if (fillWidth > 0)
            {
                using (SolidBrush fillBrush = new SolidBrush(ProgressFillColor))
                {
                    e.Graphics.FillRectangle(
                        fillBrush,
                        _progressRect.X,
                        _progressRect.Y,
                        fillWidth,
                        _progressRect.Height);
                }
            }
        }
    }

    protected override void OnFormClosed(FormClosedEventArgs e)
    {
        CleanupResources();
        base.OnFormClosed(e);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            CleanupResources();
        }
        base.Dispose(disposing);
    }

    private void CleanupResources()
    {
        if (_timer != null)
        {
            try
            {
                _timer.Stop();
                _timer.Tick -= OnTimerTick;
                _timer.Dispose();
            }
            catch { }
            _timer = null;
        }
        if (_iconImage != null)
        {
            try { _iconImage.Dispose(); }
            catch { }
            _iconImage = null;
        }
        if (_titleFont != null)
        {
            try { _titleFont.Dispose(); }
            catch { }
            _titleFont = null;
        }
        if (_statusFont != null)
        {
            try { _statusFont.Dispose(); }
            catch { }
            _statusFont = null;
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
