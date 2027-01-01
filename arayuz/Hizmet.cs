// The Engelsiz Windows service: runs the engine in system mode and makes it
// the computer's DNS, so every program reaches blocked sites. Same rules as
// Engelsiz.cs: C# 5, backslashes only through Chars.BS.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Microsoft.Win32;

namespace Engelsiz
{
    /** Questions to the engine's /api/… (the engine's key is needed). */
    static class Api
    {
        public static async Task<Dictionary<string, object>> Ask(string key, string pathAndQuery)
        {
            using (var client = new WebClient())
            {
                client.Proxy = null;
                client.Encoding = Encoding.UTF8;
                client.Headers["x-engelsiz"] = key;
                string json = await client.DownloadStringTaskAsync(
                    new Uri("http://127.0.0.1:" + Engine.Port + pathAndQuery));
                return new JavaScriptSerializer().DeserializeObject(json) as Dictionary<string, object>;
            }
        }

        /** answer["sistem"]["dns"] and friends, without throwing. */
        public static object Dig(Dictionary<string, object> answer, params string[] keys)
        {
            object current = answer;
            foreach (string key in keys)
            {
                var map = current as Dictionary<string, object>;
                if (map == null || !map.ContainsKey(key)) return null;
                current = map[key];
            }
            return current;
        }
    }

    /** Line-by-line log file with a size cap, shared by the service and the setup steps. */
    static class ServiceLog
    {
        static readonly object Gate = new object();

        public static void Write(string line)
        {
            lock (Gate)
            {
                try
                {
                    var file = new FileInfo(Paths.ServiceLog);
                    if (file.Exists && file.Length > 300 * 1024)
                    {
                        string old = Path.Combine(Paths.Data, "engelsiz-hizmet-eski.txt");
                        if (File.Exists(old)) File.Delete(old);
                        file.MoveTo(old);
                    }
                    File.AppendAllText(Paths.ServiceLog,
                        DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "  " + line + Chars.NL, Encoding.UTF8);
                }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
        }
    }

    /**
     * Points the network adapters' DNS at Engelsiz (127.0.0.1, with the old
     * server second so names still resolve if Engelsiz is down) and puts the
     * old setting back. What was there before is kept in onceki-dns.txt.
     */
    static class DnsSwitch
    {
        sealed class Saved
        {
            public string Id;
            public string Name;
            public bool Dhcp4;
            public List<string> Dns4 = new List<string>();
            public bool Dhcp6;
            public List<string> Dns6 = new List<string>();
        }

        /** Windows' placeholders for "no IPv6 DNS server configured". */
        static readonly string[] Ipv6Placeholders = { "fec0:0:0:ffff::1", "fec0:0:0:ffff::2", "fec0:0:0:ffff::3" };

        static string RegistryPath(bool ipv6, string id)
        {
            return string.Join(Chars.BS, new[]
            {
                "SYSTEM", "CurrentControlSet", "Services", ipv6 ? "Tcpip6" : "Tcpip", "Parameters", "Interfaces", id,
            });
        }

        /** True when the adapter's DNS comes from the router (DHCP), not typed in. */
        static bool FromDhcp(bool ipv6, string id)
        {
            using (RegistryKey key = Registry.LocalMachine.OpenSubKey(RegistryPath(ipv6, id)))
            {
                string typed = key == null ? null : key.GetValue("NameServer") as string;
                return string.IsNullOrWhiteSpace(typed);
            }
        }

        /** Up, real (not loopback, tunnel or VPN) adapters that reach the internet. */
        public static List<NetworkInterface> ActiveAdapters()
        {
            var found = new List<NetworkInterface>();
            foreach (NetworkInterface adapter in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (adapter.OperationalStatus != OperationalStatus.Up) continue;
                if (adapter.NetworkInterfaceType == NetworkInterfaceType.Loopback ||
                    adapter.NetworkInterfaceType == NetworkInterfaceType.Tunnel) continue;
                string description = (adapter.Description + " " + adapter.Name).ToLowerInvariant();
                if (description.Contains("vpn") || description.Contains("wintun") ||
                    description.Contains("tap-") || description.Contains("wireguard")) continue;
                bool gateway = adapter.GetIPProperties().GatewayAddresses.Any(g =>
                    g.Address.AddressFamily == AddressFamily.InterNetwork && !g.Address.Equals(IPAddress.Any));
                if (gateway) found.Add(adapter);
            }
            return found;
        }

        static List<string> Servers(NetworkInterface adapter, AddressFamily family)
        {
            var list = new List<string>();
            foreach (IPAddress address in adapter.GetIPProperties().DnsAddresses)
            {
                if (address.AddressFamily != family) continue;
                string text = address.ToString().Split('%')[0].ToLowerInvariant();
                if (text.StartsWith("127.") || text == "::1" || Ipv6Placeholders.Contains(text)) continue;
                if (!list.Contains(text)) list.Add(text);
            }
            return list;
        }

        static Dictionary<string, Saved> Load()
        {
            var saved = new Dictionary<string, Saved>();
            if (!File.Exists(Paths.SavedDns)) return saved;
            foreach (string line in File.ReadAllLines(Paths.SavedDns, Encoding.UTF8))
            {
                string[] parts = line.Split('|');
                if (parts.Length < 6) continue;
                var entry = new Saved();
                entry.Id = parts[0];
                entry.Name = parts[1];
                entry.Dhcp4 = parts[2] == "dhcp";
                entry.Dns4 = parts[3].Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries).ToList();
                entry.Dhcp6 = parts[4] == "dhcp";
                entry.Dns6 = parts[5].Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries).ToList();
                saved[entry.Id] = entry;
            }
            return saved;
        }

        static void Store(Dictionary<string, Saved> saved)
        {
            if (saved.Count == 0)
            {
                if (File.Exists(Paths.SavedDns)) File.Delete(Paths.SavedDns);
                return;
            }
            var lines = saved.Values.Select(s => string.Join("|", new[]
            {
                s.Id, s.Name, s.Dhcp4 ? "dhcp" : "elle", string.Join(",", s.Dns4),
                s.Dhcp6 ? "dhcp" : "elle", string.Join(",", s.Dns6),
            }));
            File.WriteAllLines(Paths.SavedDns, lines.ToArray(), new UTF8Encoding(false));
        }

        /** The DNS servers Engelsiz should ask: the ones that were there before it. */
        public static List<string> Upstream()
        {
            var list = new List<string>();
            foreach (Saved entry in Load().Values)
                foreach (string server in entry.Dns4)
                    if (!list.Contains(server)) list.Add(server);
            if (list.Count == 0)
                foreach (NetworkInterface adapter in ActiveAdapters())
                    foreach (string server in Servers(adapter, AddressFamily.InterNetwork))
                        if (!list.Contains(server)) list.Add(server);
            return list;
        }

        static string Quote(string name)
        {
            return Chars.Q + name + Chars.Q;
        }

        /** The netsh commands that point one adapter at Engelsiz. */
        static List<string> ApplyCommands(string name, List<string> dns4, bool hasIpv6)
        {
            var commands = new List<string>();
            commands.Add("interface ipv4 set dnsservers name=" + Quote(name) +
                " source=static address=127.0.0.1 register=primary validate=no");
            if (dns4.Count > 0)
            {
                commands.Add("interface ipv4 add dnsservers name=" + Quote(name) +
                    " address=" + dns4[0] + " index=2 validate=no");
            }
            if (hasIpv6)
            {
                commands.Add("interface ipv6 set dnsservers name=" + Quote(name) +
                    " source=static address=::1 register=primary validate=no");
            }
            return commands;
        }

        static List<string> RestoreCommands(string name, Saved entry)
        {
            var commands = new List<string>();
            if (entry.Dhcp4 || entry.Dns4.Count == 0)
            {
                commands.Add("interface ipv4 set dnsservers name=" + Quote(name) + " source=dhcp");
            }
            else
            {
                commands.Add("interface ipv4 set dnsservers name=" + Quote(name) + " source=static address=" +
                    entry.Dns4[0] + " register=primary validate=no");
                for (int i = 1; i < entry.Dns4.Count; i++)
                {
                    commands.Add("interface ipv4 add dnsservers name=" + Quote(name) + " address=" +
                        entry.Dns4[i] + " index=" + (i + 1) + " validate=no");
                }
            }
            if (entry.Dns6.Count > 0)
            {
                if (entry.Dhcp6)
                {
                    commands.Add("interface ipv6 set dnsservers name=" + Quote(name) + " source=dhcp");
                }
                else
                {
                    commands.Add("interface ipv6 set dnsservers name=" + Quote(name) + " source=static address=" +
                        entry.Dns6[0] + " register=primary validate=no");
                }
            }
            return commands;
        }

        static void Netsh(string arguments)
        {
            var info = new ProcessStartInfo(Setup.SystemTool("netsh.exe"), arguments);
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.RedirectStandardOutput = true;
            info.RedirectStandardError = true;
            using (Process run = Process.Start(info))
            {
                string output = (run.StandardOutput.ReadToEnd() + " " + run.StandardError.ReadToEnd()).Trim();
                run.WaitForExit(15000);
                ServiceLog.Write("netsh " + arguments + (output.Length > 0 ? "  -> " + output : ""));
            }
        }

        public static void FlushCache()
        {
            var info = new ProcessStartInfo(Setup.SystemTool("ipconfig.exe"), "/flushdns");
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.RedirectStandardOutput = true;
            using (Process run = Process.Start(info))
            {
                run.StandardOutput.ReadToEnd();
                run.WaitForExit(10000);
            }
        }

        static bool PointsAtEngelsiz(NetworkInterface adapter)
        {
            IPAddress first = adapter.GetIPProperties().DnsAddresses
                .FirstOrDefault(a => a.AddressFamily == AddressFamily.InterNetwork);
            return first != null && first.ToString() == "127.0.0.1";
        }

        /** Points every active adapter at Engelsiz; adapters already pointing there are left alone. */
        public static void Apply()
        {
            Dictionary<string, Saved> saved = Load();
            bool changed = false;
            foreach (NetworkInterface adapter in ActiveAdapters())
            {
                if (PointsAtEngelsiz(adapter) && saved.ContainsKey(adapter.Id)) continue;
                var entry = new Saved();
                entry.Id = adapter.Id;
                entry.Name = adapter.Name;
                entry.Dhcp4 = FromDhcp(false, adapter.Id);
                entry.Dns4 = Servers(adapter, AddressFamily.InterNetwork);
                entry.Dhcp6 = FromDhcp(true, adapter.Id);
                entry.Dns6 = Servers(adapter, AddressFamily.InterNetworkV6);
                if (saved.ContainsKey(adapter.Id) && entry.Dns4.Count == 0) entry = saved[adapter.Id];
                saved[adapter.Id] = entry;
                Store(saved);
                foreach (string command in ApplyCommands(adapter.Name, entry.Dns4, entry.Dns6.Count > 0)) Netsh(command);
                ServiceLog.Write("DNS Engelsiz'e çevrildi: " + adapter.Name + " (önceki: " +
                    (entry.Dns4.Count > 0 ? string.Join(", ", entry.Dns4) : "yok") + ")");
                changed = true;
            }
            if (changed) FlushCache();
        }

        /** Puts back what Apply changed. */
        public static void Restore()
        {
            Dictionary<string, Saved> saved = Load();
            if (saved.Count == 0) return;
            var names = NetworkInterface.GetAllNetworkInterfaces().ToDictionary(a => a.Id, a => a.Name);
            foreach (Saved entry in saved.Values)
            {
                string name = names.ContainsKey(entry.Id) ? names[entry.Id] : entry.Name;
                foreach (string command in RestoreCommands(name, entry)) Netsh(command);
                ServiceLog.Write("DNS eski hâline döndü: " + name);
            }
            Store(new Dictionary<string, Saved>());
            FlushCache();
        }

        /** What Apply would do, written to `file`; changes nothing. */
        public static int Plan(string file)
        {
            var text = new StringBuilder();
            foreach (NetworkInterface adapter in ActiveAdapters())
            {
                List<string> dns4 = Servers(adapter, AddressFamily.InterNetwork);
                List<string> dns6 = Servers(adapter, AddressFamily.InterNetworkV6);
                text.AppendLine("bağdaştırıcı: " + adapter.Name + " (" + adapter.Description + ")");
                text.AppendLine("  DNS (IPv4): " + string.Join(", ", dns4) + (FromDhcp(false, adapter.Id) ? "  [DHCP]" : "  [elle]"));
                text.AppendLine("  DNS (IPv6): " + string.Join(", ", dns6) + (FromDhcp(true, adapter.Id) ? "  [DHCP]" : "  [elle]"));
                text.AppendLine("  şimdiden Engelsiz'de: " + PointsAtEngelsiz(adapter));
                foreach (string command in ApplyCommands(adapter.Name, dns4, dns6.Count > 0))
                    text.AppendLine("  çalışacak: netsh " + command);
            }
            text.AppendLine("Engelsiz'in soracağı DNS: " + string.Join(", ", Upstream()));
            File.WriteAllText(file, text.ToString(), Encoding.UTF8);
            return 0;
        }
    }

    /** The service itself. */
    sealed class EngelsizService : ServiceBase
    {
        public const string Name = "Engelsiz";
        readonly ManualResetEvent stopping = new ManualResetEvent(false);
        Thread worker;
        volatile bool networkChanged;

        public EngelsizService()
        {
            ServiceName = Name;
            CanStop = true;
            CanShutdown = true;
            AutoLog = false;
        }

        protected override void OnStart(string[] args)
        {
            NetworkChange.NetworkAddressChanged += delegate { networkChanged = true; };
            worker = new Thread(Run);
            worker.IsBackground = true;
            worker.Start();
        }

        protected override void OnStop()
        {
            stopping.Set();
            if (worker != null) worker.Join(20000);
        }

        protected override void OnShutdown()
        {
            OnStop();
        }

        void Run()
        {
            ServiceLog.Write("Hizmet başladı (Engelsiz " + Program.Version + ").");
            var engine = new Engine();
            engine.Line += delegate(string line) { ServiceLog.Write("motor: " + line); };
            bool applied = false;
            int waitSeconds = 3;
            try
            {
                while (!stopping.WaitOne(0))
                {
                    if (!engine.Running)
                    {
                        if (applied)
                        {
                            // Engelsiz is down: give the computer its old DNS until it is back.
                            DnsSwitch.Restore();
                            applied = false;
                        }
                        applied = StartAndApply(engine);
                        if (!applied && stopping.WaitOne(waitSeconds * 1000)) break;
                        waitSeconds = applied ? 3 : Math.Min(60, waitSeconds * 2);
                    }
                    else if (networkChanged)
                    {
                        networkChanged = false;
                        if (applied) DnsSwitch.Apply();
                    }
                    if (stopping.WaitOne(3000)) break;
                }
            }
            catch (Exception error)
            {
                ServiceLog.Write("Beklenmeyen hata: " + error.GetType().Name + ": " + error.Message);
            }
            finally
            {
                try { DnsSwitch.Restore(); } catch (Exception error) { ServiceLog.Write("DNS geri alınamadı: " + error.Message); }
                engine.Stop();
                ServiceLog.Write("Hizmet durdu.");
            }
        }

        /** Starts the engine, waits until its DNS server is up, then points the computer at it. */
        bool StartAndApply(Engine engine)
        {
            List<string> upstream = DnsSwitch.Upstream();
            var extra = new Dictionary<string, string>();
            extra["ENGELSIZ_SISTEM"] = "1";
            if (upstream.Count > 0) extra["ENGELSIZ_DNS"] = string.Join(",", upstream);
            string problem = engine.Start(extra);
            if (problem != null)
            {
                ServiceLog.Write("Motor başlatılamadı: " + problem);
                return false;
            }
            File.WriteAllText(Paths.ServiceKey, engine.Key, Encoding.ASCII);
            for (int i = 0; i < 40 && engine.Running; i++)
            {
                if (stopping.WaitOne(500)) return false;
                try
                {
                    Dictionary<string, object> answer = Api.Ask(engine.Key, "/api/durum").Result;
                    if (true.Equals(Api.Dig(answer, "sistem", "dns")))
                    {
                        DnsSwitch.Apply();
                        ServiceLog.Write("Bütün programlar için açık. Sorulan DNS: " + string.Join(", ", upstream));
                        return true;
                    }
                    if (Api.Dig(answer, "sistem", "hata") != null)
                    {
                        ServiceLog.Write("Bütün programlar modu açılamadı: " + Api.Dig(answer, "sistem", "hata"));
                        return false;
                    }
                }
                catch (Exception)
                {
                    // Still starting.
                }
            }
            ServiceLog.Write("Motor hazır olmadı.");
            return false;
        }
    }

    /** Install, remove, start and stop the service (run with administrator rights). */
    static class Setup
    {
        /** By full path: a file of the same name next to Engelsiz.exe must not run instead. */
        public static string SystemTool(string name)
        {
            return Path.Combine(Environment.SystemDirectory, name);
        }

        static int Sc(string arguments)
        {
            var info = new ProcessStartInfo(SystemTool("sc.exe"), arguments);
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.RedirectStandardOutput = true;
            using (Process run = Process.Start(info))
            {
                string output = run.StandardOutput.ReadToEnd().Trim();
                run.WaitForExit(20000);
                ServiceLog.Write("sc " + arguments + "  -> " + run.ExitCode + " " + output.Replace(Chars.NL, " "));
                return run.ExitCode;
            }
        }

        public static ServiceController Find()
        {
            return ServiceController.GetServices().FirstOrDefault(s => s.ServiceName == EngelsizService.Name);
        }

        static void WaitFor(ServiceController service, ServiceControllerStatus status)
        {
            try { service.WaitForStatus(status, TimeSpan.FromSeconds(30)); }
            catch (System.ServiceProcess.TimeoutException) { }
        }

        /** Is the program in `folder` an older version than this one? */
        public static bool IsOlder(string folder)
        {
            try
            {
                string file = Path.Combine(folder, "Engelsiz.exe");
                if (Paths.Same(folder, Paths.Folder) || !File.Exists(file)) return false;
                FileVersionInfo info = FileVersionInfo.GetVersionInfo(file);
                return new Version(info.FileMajorPart, info.FileMinorPart) < new Version(Program.Version);
            }
            catch (IOException) { return false; }
        }

        /**
         * Installs for every program on the computer. The service runs with full
         * rights, so its files go to Program Files, where only administrators can
         * change them; the folder Engelsiz was downloaded to is not needed afterwards.
         */
        public static int Install()
        {
            string target = Paths.Protected;
            Paths.Data = Paths.InstalledFolder();
            bool replacing = Find() != null;
            if (replacing) StopService();
            // If an old service could not put the DNS back, do it here, from its own folder.
            DnsSwitch.Restore();
            try
            {
                Directory.CreateDirectory(target);
                if (!Paths.Same(Paths.Folder, target)) CopyProgram(target);
            }
            catch (Exception error)
            {
                if (!(error is IOException || error is UnauthorizedAccessException)) throw;
                ServiceLog.Write("Dosyalar kopyalanamadı: " + error.Message);
                if (replacing) StartService();
                return 2;
            }
            Paths.Data = target;
            ServiceLog.Write("Kurulum: " + target + " (Engelsiz " + Program.Version + ")");
            if (replacing) Sc("delete " + EngelsizService.Name);
            string program = Path.Combine(target, "Engelsiz.exe");
            string binPath = Chars.Q + Chars.BS + Chars.Q + program + Chars.BS + Chars.Q + " --hizmet" + Chars.Q;
            int created = 0;
            for (int i = 0; i < 15; i++)
            {
                created = Sc("create " + EngelsizService.Name + " binPath= " + binPath +
                    " start= auto DisplayName= " + Chars.Q + "Engelsiz" + Chars.Q);
                // 1072: Windows has not finished deleting the old one.
                if (created != 1072) break;
                Thread.Sleep(1000);
            }
            if (created != 0) return 1;
            Sc("description " + EngelsizService.Name + " " + Chars.Q +
                "Engelli siteleri VPN'siz açar: Engelsiz bilgisayarın DNS'i olur." + Chars.Q);
            Sc("failure " + EngelsizService.Name + " reset= 86400 actions= restart/5000/restart/10000/restart/30000");
            AddToWindows(program);
            return StartService();
        }

        /** The program's own files, by name: nothing else from the download folder goes along. */
        static void CopyProgram(string target)
        {
            foreach (string folder in new[] { "lib", "node" })
            {
                string from = Path.Combine(Paths.Folder, folder);
                string to = Path.Combine(target, folder);
                if (!Directory.Exists(from)) continue;
                Directory.CreateDirectory(to);
                foreach (string file in Directory.GetFiles(from)) CopyFile(file, Path.Combine(to, Path.GetFileName(file)));
            }
            foreach (string name in new[] { "engelsiz.js", "package.json", "OKU-BENI.txt", "Engelsiz.exe" })
            {
                string from = Path.Combine(Paths.Folder, name);
                if (File.Exists(from)) CopyFile(from, Path.Combine(target, name));
            }
        }

        /** Writes the contents anew; a file still held by the engine that just stopped is tried again. */
        static void CopyFile(string from, string to)
        {
            for (int attempt = 1; ; attempt++)
            {
                try
                {
                    if (File.Exists(to)) File.Delete(to);
                    using (FileStream input = File.OpenRead(from))
                    using (FileStream output = File.Create(to)) input.CopyTo(output);
                    return;
                }
                catch (Exception error)
                {
                    if (attempt == 10 || !(error is IOException || error is UnauthorizedAccessException)) throw;
                    Thread.Sleep(500);
                }
            }
        }

        static string Shortcut
        {
            get
            {
                return Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.CommonPrograms), "Engelsiz.lnk");
            }
        }

        static string UninstallKey
        {
            get
            {
                return string.Join(Chars.BS, new[]
                {
                    "SOFTWARE", "Microsoft", "Windows", "CurrentVersion", "Uninstall", "Engelsiz",
                });
            }
        }

        /** Start menu, and the list of apps in Windows' settings (to remove it from there). */
        static void AddToWindows(string program)
        {
            try
            {
                Type type = Type.GetTypeFromProgID("WScript.Shell");
                object shell = Activator.CreateInstance(type);
                object link = type.InvokeMember("CreateShortcut", System.Reflection.BindingFlags.InvokeMethod,
                    null, shell, new object[] { Shortcut });
                const System.Reflection.BindingFlags set = System.Reflection.BindingFlags.SetProperty;
                link.GetType().InvokeMember("TargetPath", set, null, link, new object[] { program });
                link.GetType().InvokeMember("WorkingDirectory", set, null, link,
                    new object[] { Path.GetDirectoryName(program) });
                link.GetType().InvokeMember("Save", System.Reflection.BindingFlags.InvokeMethod, null, link, null);
            }
            catch (Exception error)
            {
                ServiceLog.Write("Başlat menüsüne eklenemedi: " + error.Message);
            }
            using (RegistryKey key = Registry.LocalMachine.CreateSubKey(UninstallKey))
            {
                key.SetValue("DisplayName", "Engelsiz");
                key.SetValue("DisplayVersion", Program.Version);
                key.SetValue("DisplayIcon", program);
                key.SetValue("InstallLocation", Path.GetDirectoryName(program));
                key.SetValue("UninstallString", Chars.Q + program + Chars.Q + " --sil");
                key.SetValue("QuietUninstallString", Chars.Q + program + Chars.Q + " --sil --sessiz");
                key.SetValue("NoModify", 1, RegistryValueKind.DWord);
                key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
            }
        }

        /** The window's Kaldır: no service, the old DNS. The window itself stays and can install again. */
        public static int Uninstall()
        {
            Paths.Data = Paths.InstalledFolder();
            ServiceLog.Write("Kaldırma başladı.");
            if (Find() != null)
            {
                StopService();
                Sc("delete " + EngelsizService.Name);
            }
            // If the service could not put the DNS back, do it here.
            DnsSwitch.Restore();
            return 0;
        }

        /** Windows' settings → Apps → Engelsiz → Uninstall: everything goes. */
        public static int RemoveAll(bool quiet)
        {
            if (!quiet && System.Windows.Forms.MessageBox.Show(
                "Engelsiz bu bilgisayardan tamamen silinsin mi?" + Chars.NL + "DNS ayarın eski hâline döner.",
                "Engelsiz", System.Windows.Forms.MessageBoxButtons.YesNo,
                System.Windows.Forms.MessageBoxIcon.Question) != System.Windows.Forms.DialogResult.Yes) return 0;
            int code = Elevated("--sil-yonetici " + Process.GetCurrentProcess().Id);
            if (code != 0) return code;
            // This user's own settings, which the administrator step may not see.
            try { if (WindowsProxy.IsOn()) WindowsProxy.TurnOff(); }
            catch (System.ComponentModel.Win32Exception) { }
            Autostart.Set(false);
            try { if (Directory.Exists(Paths.UserFolder)) Directory.Delete(Paths.UserFolder, true); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            return 0;
        }

        /** The administrator part of RemoveAll; `caller` is the process waiting for it. */
        public static int RemoveFiles(string caller)
        {
            Uninstall();
            string target = Paths.Protected;
            string program = Path.Combine(target, "Engelsiz.exe");
            foreach (Process other in Process.GetProcessesByName("Engelsiz"))
            {
                try
                {
                    if (other.Id == Process.GetCurrentProcess().Id || other.Id.ToString() == caller) continue;
                    if (!program.Equals(other.MainModule.FileName, StringComparison.OrdinalIgnoreCase)) continue;
                    other.Kill();
                    other.WaitForExit(5000);
                }
                catch (InvalidOperationException) { }
                catch (System.ComponentModel.Win32Exception) { }
            }
            if (File.Exists(Shortcut)) File.Delete(Shortcut);
            Registry.LocalMachine.DeleteSubKey(UninstallKey, false);
            if (!Directory.Exists(target)) return 0;
            // A running program cannot delete itself: a moment later, Windows' command line does.
            string folder = Chars.Q + target + Chars.Q;
            string ping = Chars.Q + SystemTool("ping.exe") + Chars.Q;
            var info = new ProcessStartInfo(SystemTool("cmd.exe"), "/c for /l %i in (1,1,20) do @if exist " + folder +
                " (" + ping + " -n 2 127.0.0.1 >nul & rd /s /q " + folder + ")");
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.WorkingDirectory = Environment.SystemDirectory;
            Process.Start(info).Dispose();
            return 0;
        }

        public static int StartService()
        {
            ServiceController service = Find();
            if (service == null) return 1;
            if (service.Status != ServiceControllerStatus.Running)
            {
                service.Start();
                WaitFor(service, ServiceControllerStatus.Running);
            }
            return 0;
        }

        public static int StopService()
        {
            ServiceController service = Find();
            if (service == null) return 0;
            if (service.Status != ServiceControllerStatus.Stopped)
            {
                service.Stop();
                WaitFor(service, ServiceControllerStatus.Stopped);
            }
            return 0;
        }

        /** Runs this program again as administrator (Windows asks "Yes/No"). */
        public static int Elevated(string argument)
        {
            var info = new ProcessStartInfo(System.Windows.Forms.Application.ExecutablePath, argument);
            info.UseShellExecute = true;
            info.Verb = "runas";
            try
            {
                using (Process run = Process.Start(info))
                {
                    run.WaitForExit();
                    return run.ExitCode;
                }
            }
            catch (System.ComponentModel.Win32Exception)
            {
                return -1; // the user said no
            }
        }
    }
}
