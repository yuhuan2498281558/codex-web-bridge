using System;
using System.Diagnostics;
using System.Threading;
using System.Threading.Tasks;
using System.IO;
using System.Net.Http;
using System.Security.Principal;
using System.Windows;
using System.Windows.Media;
using System.Windows.Threading;
using Forms = System.Windows.Forms;

namespace Workbench
{
    internal static class Program
    {
        [STAThread]
        public static int Main(string[] args)
        {
            try
            {
                if (args.Length > 0)
                {
                    if (args.Length != 1 || args[0] != "--verify") return 2;
                    Engine.Verify();
                    new WorkbenchView();
                    return 0;
                }
                using (var user = WindowsIdentity.GetCurrent())
                {
                    string name = @"Local\CodexRemote.Workbench." + user.User.Value;
                    bool first;
                    using (var activate = new EventWaitHandle(false,EventResetMode.AutoReset,name+".Show"))
                    using (var instance = new Mutex(true,name,out first))
                    {
                        if (!first) { activate.Set(); return 0; }
                        var app = new Application { ShutdownMode=ShutdownMode.OnMainWindowClose };
                        using (var desktop = new Desktop())
                        {
                            var listener = ThreadPool.RegisterWaitForSingleObject(activate,
                                (s,t) => app.Dispatcher.BeginInvoke(new Action(desktop.Restore)), null,Timeout.Infinite,false);
                            try { return app.Run(desktop.View.Window); }
                            finally { listener.Unregister(null); }
                        }
                    }
                }
            }
            catch (Exception error)
            {
                if (args.Length > 0) Console.Error.WriteLine(error);
                else MessageBox.Show(error.Message, "Codex 远程工作台",MessageBoxButton.OK,MessageBoxImage.Error);
                return 1;
            }
        }
    }

    internal sealed class Desktop : IDisposable
    {
        internal readonly WorkbenchView View = new WorkbenchView();
        private readonly DispatcherTimer poll = new DispatcherTimer();
        private readonly Forms.NotifyIcon tray;
        private readonly System.Drawing.Icon icon;
        private readonly Forms.ContextMenuStrip menu;
        private Settings settings;
        private Bridge bridge;
        private DeviceState state;
        private DrawingImage qr;
        private string slot="phone", engine;
        private bool busy, checking, exiting, disposed;
        private int ticket;

        internal Desktop()
        {
            icon = System.Drawing.Icon.ExtractAssociatedIcon(System.Reflection.Assembly.GetExecutingAssembly().Location);
            menu = new Forms.ContextMenuStrip();
            tray = new Forms.NotifyIcon { Icon=icon, Text="Codex 远程工作台", ContextMenuStrip=menu, Visible=true };
            tray.DoubleClick += (s,e) => Restore();
            menu.Items.Add("显示工作台",null,(s,e)=>Restore());
            menu.Items.Add(new Forms.ToolStripSeparator());
            menu.Items.Add("退出窗口，保留服务",null,(s,e)=>{ exiting=true; View.Window.Close(); });
            var window = View.Window;
            window.MaxHeight = Math.Max(window.MinHeight,SystemParameters.WorkArea.Height);
            window.Height = Math.Min(window.MaxHeight,window.Height);
            window.Closing += (s,e)=>{
                if (!exiting && (busy || state!=null))
                {
                    e.Cancel = true;
                    window.Hide();
                    poll.Stop();
                }
            };
            window.ContentRendered += OnFirstRender;
            View.Btn("SettingsButton").Click += (s,e)=>View.Edit(settings,state!=null);
            View.Btn("Back").Click += (s,e)=>View.Home();
            View.Btn("Power").Click += async (s,e)=>await Operate(Power);
            View.Btn("Mobile").Click += async (s,e)=>await Switch("phone");
            View.Btn("Web").Click += async (s,e)=>await Switch("web");
            View.Btn("PairButton").Click += async (s,e)=>await Operate(Pair);
            View.Btn("CancelPair").Click += async (s,e)=>await Operate(()=>Send("cancel",null));
            View.Btn("ChooseConfig").Click += (s,e)=>View.ChooseConfig();
            View.Btn("ChooseFolder").Click += (s,e)=>View.ChooseFolder();
            View.Btn("Save").Click += async (s,e)=>await Operate(Save);
            View.Btn("Copy").Click += async (s,e)=>{
                if (state==null || state.link!="online") return;
                try
                {
                    Clipboard.SetText(Settings.Origin(state.origin)+"/");
                    View.Label("CopyLabel").Text="已复制";
                    await Task.Delay(1700);
                    View.Label("CopyLabel").Text="复制地址";
                }
                catch { View.Notice("无法复制，请按左侧显示的地址访问。",true); }
            };
            View.Btn("OpenWeb").Click += (s,e)=>{
                if (state==null || state.link!="online") return;
                try { Process.Start(new ProcessStartInfo(Settings.Origin(state.origin)+"/"){UseShellExecute=true}); }
                catch { View.Notice("无法打开默认浏览器，请复制地址访问。",true); }
            };
            poll.Tick += async (s,e)=>await Refresh();
        }

        private async void OnFirstRender(object sender, EventArgs e)
        {
            View.Window.ContentRendered -= OnFirstRender;
            await Operate(Boot);
        }

        internal async void Restore()
        {
            if (disposed) return;
            View.Window.Show();
            if (View.Window.WindowState==WindowState.Minimized) View.Window.WindowState=WindowState.Normal;
            View.Window.Activate();
            Schedule();
            await Refresh();
        }

        private void Schedule()
        {
            poll.Stop();
            if (disposed || !View.Window.IsVisible || bridge==null) return;
            poll.Interval = TimeSpan.FromMilliseconds(state==null ? 6000 :
                state.inviting!=null || state.link!="online" ? 1000 : 4000);
            poll.Start();
        }

        private void Display(string progress=null)
        {
            View.Display(state,slot,qr,settings!=null,progress);
            tray.Text=View.Window.Title;
            Schedule();
        }

        private async Task Operate(Func<Task> action)
        {
            if (busy || disposed) return;
            busy=true;
            ticket++;
            View.Busy(true);
            View.Hint();
            try { await action(); }
            catch (Exception e)
            {
                if (e is HttpRequestException || e is TaskCanceledException)
                    View.Notice("本机连接未完成，请检查服务状态后再试。",true);
                else View.Notice(e.Message,true);
            }
            finally
            {
                busy=false;
                if (!disposed) { View.Busy(false); Display(); }
            }
        }

        private async Task Boot()
        {
            Display("正在准备工作台");
            engine=await Task.Run(()=>Engine.Prepare());
            if (disposed) return;
            try
            {
                settings=Settings.Load();
                if (settings!=null) Attach();
            }
            catch
            {
                settings=null;
                View.Edit(null,false);
                throw new InvalidDataException("无法读取已保存的中转配置，请核对后重新填写。");
            }
            if (settings==null) { View.Edit(null,false); return; }
            await StartOrAttach();
        }

        private void Attach()
        {
            if (bridge!=null) bridge.Dispose();
            qr=null;
            bridge=new Bridge(settings.origin);
        }

        private async Task Save()
        {
            if (state!=null) throw new InvalidOperationException("请先在主页停止服务再更改设置。");
            var newSettings=View.ReadForm();
            string json=newSettings.Form();
            if (bridge!=null && await Existing()) { View.Home(); throw new InvalidOperationException("已有工作台运行，请先停止服务。"); }
            View.Notice("正在检查 SSH 配置和项目目录…");
            await Engine.Run(engine,"--configure",json);
            settings=newSettings;
            Attach();
            View.Home();
            await StartOrAttach();
        }

        private async Task<bool> Existing()
        {
            DeviceState next;
            try { next=await bridge.Request(slot,"status",null); }
            catch (HttpRequestException) { return false; }
            state=next;
            await EnsureQr();
            return true;
        }

        private async Task StartOrAttach()
        {
            if (await Existing()) return;
            Display("正在启动服务");
            await Engine.Run(engine,"--desktop-check");
            if (disposed) return;
            using (var child=Engine.Start(engine))
            {
                var started=Stopwatch.StartNew();
                while (started.Elapsed.TotalSeconds<24 && !disposed)
                {
                    await Task.Delay(450);
                    if (await Existing()) return;
                    if (child.HasExited) throw new InvalidOperationException("服务未启动，请检查 Codex 登录、OpenSSH 和本机端口。");
                }
            }
            if (!disposed) View.Notice("服务还在启动，工作台将继续检查本机连接。");
        }

        private async Task Power()
        {
            if (engine==null) { await Boot(); return; }
            if (settings==null) { View.Edit(null,false); return; }
            if (state==null) { await StartOrAttach(); return; }
            if (MessageBox.Show(View.Window,"手机和浏览器将断开，本轮远控任务会中断，尚未发送的等待消息也会清除。配对记录保留。",
                "停止桥接和隧道？",MessageBoxButton.YesNo,MessageBoxImage.Warning,MessageBoxResult.No)!=MessageBoxResult.Yes) return;
            if (!await Existing()) { state=null; return; }
            Display("正在停止服务");
            await Engine.Run(engine,"--stop");
            for (int i=0;i<10;i++)
            {
                await Task.Delay(400);
                if (!await Existing()) { state=null; qr=null; return; }
            }
            throw new InvalidOperationException("本机仍在运行，请稍后核对服务状态。");
        }

        private async Task Switch(string next)
        {
            if (busy || slot==next) return;
            if (state==null) { slot=next; Display(); return; }
            await Operate(async ()=>{
                var status=await bridge.Request(next,"status",null);
                slot=next; state=status;
            });
        }

        private async Task Pair()
        {
            if (state==null) return;
            if (state.paired!=null)
            {
                var title=slot=="phone"?"解除手机浏览器配对？":"解除电脑浏览器配对？";
                if (MessageBox.Show(View.Window,"该设备立即失去访问权限，等待消息会取消。另一台设备仍可使用，已开始的任务会继续。",
                    title,MessageBoxButton.YesNo,MessageBoxImage.Warning,MessageBoxResult.No)==MessageBoxResult.Yes)
                    await Send("reset",state.paired);
            }
            else if (state.pending!=null) await Send("accept",state.pending);
            else await Send(state.code==null?"invite":"cancel",null);
        }

        private async Task Send(string action,string fingerprint)
        {
            state=await bridge.Request(slot,action,fingerprint);
        }

        private async Task EnsureQr()
        {
            if (qr!=null || state==null || state.link!="online") return;
            var current=bridge;
            try
            {
                var image=await current.Qr();
                if (current==bridge) qr=image;
            }
            catch { View.Notice("暂时无法加载二维码，请复制地址访问。",true); }
        }

        private async Task Refresh()
        {
            if (busy || checking || disposed || bridge==null || View.Editing) return;
            checking=true;
            int stamp=ticket;
            try
            {
                var next=await bridge.Request(slot,"status",null);
                if (stamp!=ticket || disposed || View.Editing) return;
                if (state==null || next.link!=state.link) View.Hint();
                state=next;
                await EnsureQr();
                if (stamp==ticket && !disposed) Display();
            }
            catch (Exception e)
            {
                if (stamp!=ticket || disposed) return;
                bool previous=state!=null;
                state=null; qr=null; Display();
                if (previous || e is InvalidDataException) View.Notice("未能核对本机服务，请检查连接。",true);
            }
            finally { checking=false; }
        }

        public void Dispose()
        {
            disposed=true;
            poll.Stop();
            if (bridge!=null) bridge.Dispose();
            tray.Visible=false;
            tray.Dispose();
            menu.Dispose();
            if (icon!=null) icon.Dispose();
        }
    }
}
