using System;
using System.IO;
using System.Reflection;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Markup;
using System.Windows.Media;
using Forms = System.Windows.Forms;

namespace Workbench
{
    internal sealed class WorkbenchView
    {
        internal readonly Window Window;
        internal T Get<T>(string id) where T : FrameworkElement { return (T)Window.FindName(id); }
        internal Button Btn(string name) { return Get<Button>(name); }
        internal TextBlock Label(string name) { return Get<TextBlock>(name); }
        private TextBox Field(string name) { return Get<TextBox>(name); }
        private void Show(string id, bool visible)
        {
            Get<FrameworkElement>(id).Visibility = visible ? Visibility.Visible : Visibility.Collapsed;
        }
        private static SolidColorBrush ColorOf(string color)
        {
            return (SolidColorBrush)new BrushConverter().ConvertFromString(color);
        }

        private readonly Action<string> copyText;
        private string copyValue, copySlot, copyLabel;
        private DateTime copyUntil;
        private int copyRevision;

        internal WorkbenchView(Action<string> clipboard = null)
        {
            using (var xaml = Assembly.GetExecutingAssembly().GetManifestResourceStream("Workbench.xaml"))
                Window = (Window)XamlReader.Load(xaml);
            Label("Version").Text = "v" + Build.Version;
            copyText = clipboard ?? new Action<string>(Clipboard.SetText);
            Btn("CopyDigits").Click += CopyDigits;
        }

        private async void CopyDigits(object sender, RoutedEventArgs args)
        {
            if (copyValue == null || !Btn("CopyDigits").IsEnabled) return;
            if (DateTime.UtcNow >= copyUntil)
            {
                Btn("CopyDigits").IsEnabled = false;
                Notice("配对已过期，请重新生成配对码。", true);
                return;
            }
            int revision = ++copyRevision;
            try { copyText(copyValue); }
            catch { Notice("剪贴板暂时不可用，请稍后重试。", true); return; }
            Label("CopyDigitsLabel").Text = "已复制";
            await Task.Delay(1700);
            if (revision == copyRevision) Label("CopyDigitsLabel").Text = copyLabel;
        }

        private void ShowPairValue(DeviceState state, string slot, bool online)
        {
            string identifier = state == null ? null : state.paired ?? state.pending;
            bool code = identifier == null;
            string value = state == null ? null : identifier ?? state.code;
            if (value != null && (state.slot != slot ||
                !Regex.IsMatch(value, code ? @"\A[0-9]{8}\z" : @"\A[A-F0-9]{8}\z") ||
                (state.paired == null && (state.inviting != slot || !(state.seconds > 0))))) value = null;
            string label = code ? "复制配对码" : "复制编号";
            if (copySlot != slot || copyValue != value || copyLabel != label)
            {
                copyRevision++;
                copyLabel = label;
                copySlot = slot;
                copyValue = value;
                Label("CopyDigitsLabel").Text = label;
            }
            copyUntil = value == null || state.paired != null ? DateTime.MaxValue : DateTime.UtcNow.AddSeconds(state.seconds.Value);
            Label("Digits").Text = value == null ? "" : code ? value.Insert(4," ") : value;
            Show("PairValue",value != null);
            Btn("CopyDigits").IsEnabled = value != null && online;
        }

        internal bool Editing { get { return Get<StackPanel>("Editor").Visibility == Visibility.Visible; } }
        internal void Notice(string text, bool error = false)
        {
            Label("Notice").Foreground = ColorOf(error ? "#AB3925" : "#656B75");
            Label("Notice").Text = text;
            Show("Lock", !error);
        }
        internal void Hint()
        {
            Notice(Editing ? "连接设置只保存在当前 Windows 用户目录。无需填写模型 Key 或私钥内容。" :
                "只配对你信任的浏览器。服务运行时，关闭窗口会收起到系统托盘。");
        }

        internal void Edit(Settings input, bool running)
        {
            input = input ?? new Settings();
            Show("Dashboard",false);
            Show("Editor",true);
            Show("SettingsButton",false);
            Get<ScrollViewer>("ContentScroll").ScrollToTop();
            Label("EditTitle").Text = String.IsNullOrEmpty(input.origin) ? "连接这台电脑" : "连接设置";
            Label("EditHelp").Text = running ? "服务运行中。若要更改配置，请先在主页停止服务。" :
                "使用为这台电脑分配的独立入口，例如 https://phone.example.com:35445。";
            Field("OriginField").Text = input.origin ?? "";
            Field("PortField").Text = input.remotePort.ToString();
            Field("HostField").Text = input.sshHost ?? "";
            Field("ConfigField").Text = input.sshConfig ?? "";
            Field("FolderField").Text = input.workspace ?? "";
            foreach (var name in new[]{"OriginField","HostField","PortField","ConfigField","FolderField"})
                Field(name).IsReadOnly = running;
            Show("Save",!running);
            Show("ChooseFolder",!running);
            Show("ChooseConfig",!running);
            Hint();
        }

        internal void Home()
        {
            Show("Editor",false);
            Show("Dashboard",true);
            Show("SettingsButton",true);
            Get<ScrollViewer>("ContentScroll").ScrollToTop();
            Hint();
        }

        internal Settings ReadForm()
        {
            int port;
            if (!Int32.TryParse(Field("PortField").Text.Trim(),out port))
                throw new InvalidDataException("回环端口需要填写数字。");
            return new Settings {
                origin=Field("OriginField").Text.Trim(), sshHost=Field("HostField").Text.Trim(),
                remotePort=port, sshConfig=Field("ConfigField").Text.Trim().Trim('"'),
                workspace=Field("FolderField").Text.Trim().Trim('"')
            };
        }

        internal void ChooseConfig()
        {
            var open = new Microsoft.Win32.OpenFileDialog {Title="选择 OpenSSH 配置文件",CheckFileExists=true,Multiselect=false};
            if (open.ShowDialog(Window) == true) Field("ConfigField").Text = open.FileName;
        }
        internal void ChooseFolder()
        {
            using (var open = new Forms.FolderBrowserDialog { Description="选择默认项目目录", ShowNewFolderButton=false })
            {
                if (Directory.Exists(Field("FolderField").Text)) open.SelectedPath = Field("FolderField").Text;
                if (open.ShowDialog() == Forms.DialogResult.OK) Field("FolderField").Text = open.SelectedPath;
            }
        }

        internal void Busy(bool value)
        {
            foreach (var name in new[]{"SettingsButton","Editor","Dashboard"})
                Get<FrameworkElement>(name).IsEnabled = !value;
        }

        internal void Display(DeviceState state, string slot, DrawingImage qr, bool configured, string progress = null)
        {
            var active = state != null;
            var online = active && state.link == "online";
            bool pending = progress != null;
            var status = pending ? progress : online ? "工作台已连接" :
                !active ? (configured ? "服务已停止" : "还未配置中转") :
                state.link == "checking" ? "正在连接中转" :
                state.link == "mismatch" ? "入口指向其他电脑" : "中转连接中断";
            Label("Headline").Text = status;
            Window.Title = "Codex 远程工作台 · " + (online && !pending ? "已连接" : status);
            Label("Subtitle").Text = pending ? "正在准备本机服务，请稍候。" :
                online ? "本机桥接和 SSH 隧道均已连通，可以远程继续 Codex 对话。" :
                !active ? (configured ? "启动后可使用已配对的手机和电脑浏览器。" : "填写这台电脑的连接信息，开始配对。") :
                state.link == "mismatch" ? "请核对 HTTPS 入口和回环端口，暂时不要配对。" :
                state.link == "checking" ? "本机桥接已启动，正在核对远程入口。" : "本机桥接仍在运行，隧道将自动重试。";
            string color = pending || (active && state.link=="checking") ? "#4A79DF" : online ? "#119362" :
                active ? "#C97818" : "#949BA6";
            var halo = ColorOf(color);
            halo.Opacity = .14;
            Get<System.Windows.Shapes.Ellipse>("Light").Fill = ColorOf(color);
            Get<System.Windows.Shapes.Ellipse>("Halo").Fill = halo;
            Label("PowerLabel").Text = pending ? "请稍候" : active ? "停止服务" : configured ? "启动服务" : "开始配置";
            Btn("Power").Style = (Style)Window.FindResource(active ? (object)typeof(Button) : "Primary");
            Btn("Power").IsEnabled = !pending;
            string address = online ? state.origin : "连接后显示地址";
            Label("Address").Text = address;
            Label("Address").ToolTip = online ? address : null;
            Label("QrHint").Text = online ? (qr == null ? "远程访问入口" : "扫码打开工作台") : "远程访问入口";
            Get<Image>("QrCode").Source = online ? qr : null;
            Show("QrBlank",!online || qr==null);
            Btn("Copy").IsEnabled = Btn("OpenWeb").IsEnabled = online;
            Btn("Mobile").Tag = slot=="phone" ? "active" : "";
            Btn("Web").Tag = slot=="web" ? "active" : "";
            Show("PhonePaired",active && state.pairings.ContainsKey("phone"));
            Show("WebPaired",active && state.pairings.ContainsKey("web"));
            string target = slot=="phone" ? "手机浏览器" : "电脑浏览器";
            bool paired = active && state.paired!=null;
            bool confirm = active && state.pending!=null;
            bool hasCode = active && state.code!=null;
            bool blocked = active && state.inviting!=null && state.inviting!=slot;
            Label("PairHeading").Text = paired ? target+"已配对" : confirm ? "核对设备编号" :
                hasCode ? "输入配对码" : "配对"+target;
            Label("PairInfo").Text = paired ? "使用原浏览器打开工作台即可继续。设备编号" :
                confirm ? "请确认另一端显示的设备编号与下方一致。" :
                hasCode ? "在"+target+"打开工作台，输入下方的 8 位数字。" :
                !online ? "连接后可为手机和另一台电脑分别配对。" :
                slot=="phone" ? "用手机相机扫码，在常用浏览器中打开工作台。" :
                "复制左侧的地址，在另一台电脑的常用浏览器中打开。";
            ShowPairValue(state,slot,online && !pending);
            var seconds = TimeSpan.FromSeconds(active ? Math.Max(0,state.seconds ?? 0) : 0);
            Label("PairNote").Text = paired ? "可查看本机全部项目，操作前需确认对话权限。" :
                blocked ? "另一台设备正在配对，请先完成或取消。" :
                hasCode || confirm ? "剩余时间  " + seconds.ToString(@"mm\:ss") :
                "配对码 5 分钟内有效，需要在此处确认。";
            var pair = Btn("PairButton");
            pair.Style = (Style)Window.FindResource(paired || hasCode ? (object)typeof(Button) : "Primary");
            pair.HorizontalAlignment = paired ? HorizontalAlignment.Left : HorizontalAlignment.Stretch;
            pair.Content = paired ? "解除配对" : confirm ? "编号一致，允许配对" : hasCode ? "取消配对" : "生成配对码";
            pair.IsEnabled = paired || hasCode || (online && !blocked);
            Show("CancelPair",confirm);
        }
    }
}
