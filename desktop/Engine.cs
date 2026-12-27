using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace Workbench
{
    // Only install signed-off application files from this executable. The profile,
    // device registrations and SSH configuration live outside the versioned cache.
    internal static class Engine
    {
        internal static readonly string Local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        internal static readonly string Profile = Path.Combine(Local, "CodexWebBridge", "phone-relay.json");
        private static readonly string Base = Path.Combine(Local, "CodexRemoteWorkbench");

        private static string Sha(Stream input)
        {
            using (var h = SHA256.Create())
                return BitConverter.ToString(h.ComputeHash(input)).Replace("-", "").ToLowerInvariant();
        }

        private static void Check(bool ok)
        {
            if (!ok) throw new InvalidDataException("工作台文件校验失败，请使用完整、可信的 EXE 重新启动。");
        }

        private static void LocalDirectory(string path)
        {
            if (!Directory.Exists(path))
            {
                var rights = new DirectorySecurity();
                rights.SetAccessRuleProtection(true, false);
                var flags = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
                using (var account = WindowsIdentity.GetCurrent())
                {
                    foreach (var sid in new[] { account.User, new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null) })
                        rights.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl, flags,
                            PropagationFlags.None, AccessControlType.Allow));
                }
                Directory.CreateDirectory(path, rights);
            }
            Check((File.GetAttributes(path) & FileAttributes.ReparsePoint) == 0);
        }

        private static void Extract(ZipArchiveEntry entry, string root, string relative, string expected)
        {
            var path = root;
            string[] parts = relative.Split('/');
            for (int i = 0; i < parts.Length; i++)
            {
                Check(Regex.IsMatch(parts[i], @"^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$") && !parts[i].EndsWith("."));
                path = Path.Combine(path, parts[i]);
                if (i != parts.Length - 1) LocalDirectory(path);
            }
            if (!File.Exists(path))
            {
                var temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
                try
                {
                    using (var output = new FileStream(temp, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None))
                    {
                        using (var input = entry.Open()) input.CopyTo(output);
                        output.Position = 0;
                        Check(Sha(output) == expected);
                    }
                    File.Move(temp, path);
                }
                finally { if (File.Exists(temp)) File.Delete(temp); }
            }
            else
            {
                Check((File.GetAttributes(path) & FileAttributes.ReparsePoint) == 0);
                using (var data = File.OpenRead(path)) Check(Sha(data) == expected);
            }
        }

        internal static string Prepare() { return Unpack(Base); }
        internal static void Verify() { Unpack(null); }

        // A null destination performs a read-only integrity check on the actual EXE.
        internal static string Unpack(string destination)
        {
            string folder = null;
            if (destination != null)
            {
                LocalDirectory(destination);
                folder = Path.Combine(destination, Build.Version + "-" + Build.Digest.Substring(0, 16));
                LocalDirectory(folder);
            }
            using (var data = Assembly.GetExecutingAssembly().GetManifestResourceStream("Payload.zip"))
            {
                Check(data != null && Sha(data) == Build.Digest);
                data.Position = 0;
                using (var zip = new ZipArchive(data, ZipArchiveMode.Read, false, Encoding.UTF8))
                {
                    var prefix = Build.Archive + "/";
                    var manifest = zip.GetEntry(prefix + "SHA256SUMS.txt");
                    Check(manifest != null && manifest.Length < 65536);
                    var sums = new Dictionary<string, string>(StringComparer.Ordinal);
                    using (var r = new StreamReader(manifest.Open(), Encoding.UTF8))
                    {
                        string row;
                        while ((row = r.ReadLine()) != null)
                        {
                            Check(Regex.IsMatch(row, @"^[0-9a-f]{64}  .+$"));
                            sums.Add(row.Substring(66), row.Substring(0, 64));
                        }
                    }
                    foreach (string name in new[] { "app/phone/main.mjs", "app/phone/profile.mjs", "runtime/node.exe",
                        "runtime/LICENSE.txt", "app/LICENSE", "app/public/app.js", "app/phone/uqr.mjs" })
                        Check(sums.ContainsKey(name));
                    foreach (var entry in zip.Entries)
                    {
                        if (entry == manifest) continue;
                        Check(entry.FullName.StartsWith(prefix, StringComparison.Ordinal));
                        string relative = entry.FullName.Substring(prefix.Length);
                        Check(sums.ContainsKey(relative));
                        if (folder == null)
                        {
                            using (var content = entry.Open()) Check(Sha(content) == sums[relative]);
                        }
                        else if ((relative.StartsWith("app/", StringComparison.Ordinal) &&
                            !relative.StartsWith("app/test/", StringComparison.Ordinal)) ||
                            relative == "runtime/node.exe" || relative == "runtime/LICENSE.txt")
                        {
                            Extract(entry, folder, relative, sums[relative]);
                        }
                        sums.Remove(relative);
                    }
                    Check(sums.Count == 0);
                }
            }
            return folder;
        }

        private static ProcessStartInfo Command(string root, string mode)
        {
            var start = new ProcessStartInfo(Path.Combine(root, "runtime", "node.exe"), @"app\phone\main.mjs " + mode);
            start.WorkingDirectory = root;
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.WindowStyle = ProcessWindowStyle.Hidden;
            start.EnvironmentVariables.Remove("NODE_OPTIONS");
            start.EnvironmentVariables.Remove("NODE_PATH");
            return start;
        }

        internal static Process Start(string root)
        {
            // No pipes tied to the UI lifetime. A closed panel must not interrupt a running turn.
            return Process.Start(Command(root, "--desktop"));
        }

        internal static async Task Run(string root, string mode, string json = null)
        {
            if (mode != "--configure" && mode != "--desktop-check" && mode != "--stop")
                throw new ArgumentOutOfRangeException("mode");
            var start = Command(root, mode);
            start.RedirectStandardError = true;
            start.RedirectStandardOutput = true;
            start.StandardErrorEncoding = Encoding.UTF8;
            start.RedirectStandardInput = json != null;
            using (var process = Process.Start(start))
            {
                var error = process.StandardError.ReadToEndAsync();
                var output = process.StandardOutput.ReadToEndAsync();
                if (json != null)
                {
                    byte[] bytes = Encoding.UTF8.GetBytes(json);
                    await process.StandardInput.BaseStream.WriteAsync(bytes, 0, bytes.Length);
                    process.StandardInput.Close();
                }
                if (!await Task.Run(() => process.WaitForExit(20000)))
                {
                    try { process.Kill(); } catch (InvalidOperationException) {}
                    throw new InvalidOperationException("本机操作超时，请检查 OpenSSH 和文件权限。");
                }
                await output;
                string message = (await error).Trim();
                if (process.ExitCode != 0)
                    throw new InvalidOperationException(message.Length > 0 && message.Length < 220 ?
                        message : "本机启动检查失败，请检查 Codex、SSH 配置和项目目录。");
            }
        }
    }
}
