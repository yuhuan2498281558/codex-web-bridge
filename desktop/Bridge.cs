using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net.Http;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Media;

namespace Workbench
{
    internal class Settings
    {
        public string origin { get; set; }
        public string sshConfig { get; set; }
        public string sshHost { get; set; }
        public int remotePort { get; set; }
        public string workspace { get; set; }

        public Settings() { sshHost = "codex-phone"; remotePort = 18747; }

        internal static Settings Load()
        {
            if (!File.Exists(Engine.Profile)) return null;
            if (new FileInfo(Engine.Profile).Length > 16384) throw new InvalidDataException("连接设置无效，请重新填写。");
            return new JavaScriptSerializer().Deserialize<Settings>(File.ReadAllText(Engine.Profile, Encoding.UTF8));
        }

        internal static string Origin(string value)
        {
            Uri uri;
            if (!Uri.TryCreate(value, UriKind.Absolute, out uri) || uri.Scheme != Uri.UriSchemeHttps ||
                uri.UserInfo != "" || uri.AbsolutePath != "/" || uri.Query != "" || uri.Fragment != "" ||
                uri.HostNameType == UriHostNameType.Unknown || uri.Port <= 0 ||
                value.IndexOfAny(new[] {'\\','\r','\n','\t',' '}) != -1)
                throw new InvalidDataException("请填写独立的 HTTPS 地址，可以包含端口，请勿添加路径、账号或密码。");
            return uri.GetLeftPart(UriPartial.Authority);
        }

        private static bool LocalPath(string path)
        {
            return !String.IsNullOrEmpty(path) && Regex.IsMatch(path, @"^[a-zA-Z]:[\\/]");
        }

        internal string Form()
        {
            origin = Origin(origin);
            if (remotePort < 1024 || remotePort > 65535 || remotePort == 18746)
                throw new InvalidDataException("请填写 1024 至 65535 的回环端口，18746 为本机管理端口。");
            if (!Regex.IsMatch(sshHost ?? "", @"^[a-zA-Z0-9][a-zA-Z0-9._-]*$"))
                throw new InvalidDataException("请填写 SSH 配置中对应的 Host 别名。");
            if (!LocalPath(sshConfig) || !File.Exists(sshConfig))
                throw new InvalidDataException("请选择本机已有的 SSH 配置文件。");
            if (!LocalPath(workspace) || !Directory.Exists(workspace))
                throw new InvalidDataException("请选择本机已有的默认项目目录。");
            return new JavaScriptSerializer().Serialize(this);
        }
    }

    internal sealed class DeviceState
    {
        public string bridge { get; set; }
        public string origin { get; set; }
        public string link { get; set; }
        public string slot { get; set; }
        public string inviting { get; set; }
        public string paired { get; set; }
        public string pending { get; set; }
        public string code { get; set; }
        public int? seconds { get; set; }
        public bool waiting { get; set; }
        public Dictionary<string,string> pairings { get; set; }
        public string error { get; set; }
    }

    internal sealed class Bridge : IDisposable
    {
        private readonly HttpClient client;
        private readonly string expected;
        internal const string Local = "http://127.0.0.1:18746";
        internal Bridge(string expectedOrigin) : this(expectedOrigin, Local) {}
        internal Bridge(string expectedOrigin, string address)
        {
            var uri = new Uri(address);
            if (uri.Scheme != "http" || uri.Host != "127.0.0.1" || !uri.IsLoopback)
                throw new ArgumentException("管理地址必须为本机回环地址。");
            expected = Settings.Origin(expectedOrigin);
            client = new HttpClient(new HttpClientHandler { UseCookies=false, AllowAutoRedirect=false, UseProxy=false });
            client.BaseAddress = uri;
            client.Timeout = TimeSpan.FromSeconds(3);
            client.MaxResponseContentBufferSize = 1024 * 1024;
            client.DefaultRequestHeaders.Add("Origin", uri.GetLeftPart(UriPartial.Authority));
            client.DefaultRequestHeaders.Add("X-Codex-Phone","1");
        }

        public async Task<DeviceState> Request(string slot, string action, string fingerprint)
        {
            var serializer = new JavaScriptSerializer();
            var args = new Dictionary<string,string> { {"action",action}, {"slot",slot} };
            if (fingerprint != null) args.Add("fingerprint", fingerprint);
            using (var content = new StringContent(serializer.Serialize(args), Encoding.UTF8, "application/json"))
            using (var response = await client.PostAsync("/device", content))
            {
                DeviceState result = null;
                try { result = serializer.Deserialize<DeviceState>(await response.Content.ReadAsStringAsync()); }
                catch (ArgumentException) {}
                catch (InvalidOperationException) {}
                if (result != null && !response.IsSuccessStatusCode && !String.IsNullOrEmpty(result.error))
                    throw new InvalidOperationException(result.error);
                if (!response.IsSuccessStatusCode || result == null || result.bridge != "codex-phone-v2" ||
                    result.slot != slot || result.pairings == null || Settings.Origin(result.origin) != expected)
                    throw new InvalidDataException("本机端口的服务与当前配置不符，请检查是否已启动其他版本。");
                return result;
            }
        }

        public async Task<DrawingImage> Qr()
        {
            string svg = await client.GetStringAsync("/entry.svg");
            return DecodeQr(svg);
        }

        // Consume only the square-module geometry produced by the bundled QR library.
        // No HTML, external image requests, URL parameters or arbitrary XAML from the server.
        internal static DrawingImage DecodeQr(string svg)
        {
            var size = Regex.Match(svg, "viewBox=\"0 0 ([0-9]{2,4}) ([0-9]{2,4})\"");
            var path = Regex.Match(svg, " d=\"([0-9M,hvZz-]+)\"");
            if (!size.Success || size.Groups[1].Value != size.Groups[2].Value || !path.Success ||
                path.Length > 800000) throw new InvalidDataException("二维码不可用，请复制地址。");
            int side = Int32.Parse(size.Groups[1].Value, CultureInfo.InvariantCulture);
            var group = new DrawingGroup();
            group.Children.Add(new GeometryDrawing(Brushes.White,null,new RectangleGeometry(new Rect(0,0,side,side))));
            group.Children.Add(new GeometryDrawing(Brushes.Black,null,Geometry.Parse(path.Groups[1].Value)));
            RenderOptions.SetEdgeMode(group,EdgeMode.Aliased);
            var image = new DrawingImage(group);
            image.Freeze();
            return image;
        }

        public void Dispose() { client.Dispose(); }
    }
}
