using System;
using System.Diagnostics;
using System.IO;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace Workbench
{
    internal static class DesktopTests
    {
        private static void Assert(bool ok, string message) { if (!ok) throw new Exception(message); }
        private static void Capture(WorkbenchView ui, string directory, string name)
        {
            ui.Window.UpdateLayout();
            var root = (FrameworkElement)ui.Window.Content;
            int width=(int)root.ActualWidth, height=(int)root.ActualHeight;
            Assert(width>600 && height>400,"WPF layout was not measured");
            Assert(ui.Get<ScrollViewer>("ContentScroll").ScrollableHeight<=1,"Default view needs unexpected scrolling: "+name);
            var bitmap=new RenderTargetBitmap(width,height,96,96,PixelFormats.Pbgra32);
            bitmap.Render(root);
            var png=new PngBitmapEncoder();
            png.Frames.Add(BitmapFrame.Create(bitmap));
            using(var file=File.Create(Path.Combine(directory,name+".png"))) png.Save(file);
        }

        [STAThread]
        public static int Main(string[] args)
        {
            var app=new Application {ShutdownMode=ShutdownMode.OnExplicitShutdown};
            app.Startup += async (s,e)=>{
                try { await Run(args[0]);app.Shutdown(0); }
                catch(Exception error){Console.Error.WriteLine(error);app.Shutdown(1);}
            };
            return app.Run();
        }

        private static async Task Run(string output)
        {
            var baseDir=Path.GetFullPath(output);
            string name="测试 cache "+Guid.NewGuid().ToString("N");
            var temp=Path.Combine(baseDir,name);
            Assert(!Directory.Exists(temp),"Test directory already exists");
            string clipboard=null;
            var ui=new WorkbenchView(value=>{clipboard=value;});
            Action copy=()=>ui.Btn("CopyDigits").RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            ui.Window.ShowInTaskbar=false;
            ui.Window.ShowActivated=false;
            ui.Window.WindowStartupLocation=WindowStartupLocation.Manual;
            ui.Window.Left=-20000;
            ui.Window.Top=-20000;
            ui.Window.Show();
            try
            {
                var engine=await Task.Run(()=>Engine.Unpack(temp));
                Assert(engine==Engine.Unpack(temp),"cached engine folder changed");
                var script=Path.Combine(engine,"app","phone","main.mjs");
                Assert(File.Exists(script) && !File.Exists(Path.Combine(engine,"app","phone","relay.local.json")),
                    "Stand-alone application file set incorrect");
                byte[] original=File.ReadAllBytes(script);
                File.AppendAllText(script,"// disposable test change");
                bool refused=false;
                try { Engine.Unpack(temp); } catch (InvalidDataException) { refused=true; }
                Assert(refused,"Changed cached file not rejected");
                File.WriteAllBytes(script,original);
                Engine.Unpack(temp);
                Console.WriteLine("PASS first launch, UTF-8 path, cache reuse, integrity check");
                const string origin="https://phone.example.com:35445";
                ui.Display(null,"phone",null,false);
                ui.Edit(null,false);
                Capture(ui,output,"first-run");
                var settings=new Settings {origin=origin,sshConfig=Path.Combine(engine,"app","phone","ssh_config.example"),workspace=engine};
                ui.Edit(settings,false);
                Assert(ui.ReadForm().Form()==settings.Form(),"Settings form did not round trip");
                var savedRoot=Environment.GetEnvironmentVariable("LOCALAPPDATA");
                var sandbox=Directory.CreateDirectory(Path.Combine(temp,"临时用户")).FullName;
                try
                {
                    // Child JavaScript reads only LOCALAPPDATA for its persistent settings.
                    // No startup/stop command and no real relay connection are made here.
                    Environment.SetEnvironmentVariable("LOCALAPPDATA",sandbox);
                    await Engine.Run(engine,"--configure",settings.Form());
                    var path=Path.Combine(sandbox,"CodexWebBridge","phone-relay.json");
                    var json=File.ReadAllText(path);
                    var serialized=new System.Web.Script.Serialization.JavaScriptSerializer().Deserialize<Settings>(json);
                    Assert(serialized.Form()==settings.Form(),"Settings transfer into protected profile failed");
                    bool rejected=false;
                    settings.origin="https://wrong.example.com:35445";
                    try { await Engine.Run(engine,"--configure",settings.Form()); }
                    catch(InvalidOperationException) { rejected=true; }
                    Assert(rejected && File.ReadAllText(path)==json,"Rejected entry overwrote valid settings");
                    settings.origin=origin;
                    Console.WriteLine("PASS isolated native settings save, SSH -G validation, wrong host leaves valid settings intact");
                }
                finally { Environment.SetEnvironmentVariable("LOCALAPPDATA",savedRoot); }
                foreach (var bad in new[]{"http://example.com","https://x@y.example","https://example.com/admin","file:///test","https://example.com?q=a"})
                {
                    bool invalid=false;
                    try {Settings.Origin(bad);} catch (InvalidDataException) {invalid=true;}
                    Assert(invalid,"Untrusted origin accepted");
                }
                ui.Edit(settings,true);
                Assert(ui.Get<TextBox>("ConfigField").IsReadOnly && !ui.Btn("Save").IsVisible,"Settings editable while connected");
                ui.Home();
                ui.Display(null,"phone",null,true);
                Capture(ui,output,"stopped");
                Console.WriteLine("PASS settings, input checks, read-only state, stopped screen");
                var fixture=Path.GetFullPath(Path.Combine("test","desktop-fixture.mjs"));
                var start=new ProcessStartInfo(Path.Combine(engine,"runtime","node.exe"),"\""+fixture+"\""){
                    WorkingDirectory=engine,CreateNoWindow=true,UseShellExecute=false,
                    RedirectStandardInput=true, RedirectStandardOutput=true, RedirectStandardError=true
                };
                using (var helper=Process.Start(start))
                {
                    try
                    {
                        var endpoint=await helper.StandardOutput.ReadLineAsync();
                        if (endpoint==null) throw new Exception(await helper.StandardError.ReadToEndAsync());
                        Assert(endpoint.StartsWith("http://127.0.0.1:") && endpoint!=Bridge.Local,"not a test listener");
                        using (var mismatch=new Bridge("https://different.example.com",endpoint))
                        {
                            bool mismatchRejected=false;
                            try { await mismatch.Request("phone","status",null); } catch (InvalidDataException) {mismatchRejected=true;}
                            Assert(mismatchRejected,"Mismatched service accepted");
                        }
                        using (var bridge=new Bridge(origin,endpoint))
                        {
                            var qr=await bridge.Qr();
                            var status=await bridge.Request("phone","status",null);
                            ui.Display(status,"phone",qr,true);
                            Capture(ui,output,"online");
                            Assert(ui.Window.Title.EndsWith("已连接"),"Missing connection state from taskbar");
                            Assert(ui.Btn("PairButton").IsEnabled && ui.Btn("Copy").IsEnabled,"Online actions unavailable");
                            Assert(!ui.Btn("CopyDigits").IsVisible,"Copy available without a code");
                            var sample=new DeviceState {
                                slot="phone", inviting="phone", link="online", origin=origin,
                                code="00123456",seconds=180,pairings=status.pairings
                            };
                            ui.Display(sample,"phone",qr,true);
                            Capture(ui,output,"invite");
                            Assert(ui.Label("Digits").Text=="0012 3456" && ui.Label("CopyDigitsLabel").Text=="复制配对码","Expected grouped code");
                            copy();
                            Assert(clipboard=="00123456" && ui.Label("CopyDigitsLabel").Text=="已复制","Copy lost leading zeros");
                            sample.seconds=179;
                            ui.Display(sample,"phone",qr,true);
                            Assert(ui.Label("CopyDigitsLabel").Text=="已复制","Refresh removed copy confirmation");
                            clipboard=null;
                            sample.seconds=0;
                            ui.Display(sample,"phone",qr,true);
                            copy();
                            Assert(clipboard==null && !ui.Btn("CopyDigits").IsVisible,"Copied expired code");
                            sample.seconds=90;
                            sample.link="offline";
                            ui.Display(sample,"phone",qr,true);
                            copy();
                            Assert(clipboard==null && !ui.Btn("CopyDigits").IsEnabled,"Copied disconnected code");
                            sample.link="online";
                            ui.Display(sample,"web",qr,true);
                            copy();
                            Assert(clipboard==null && !ui.Btn("CopyDigits").IsVisible,"Copied different slot");
                            sample.code="invalid!";
                            ui.Display(sample,"phone",qr,true);
                            copy();
                            Assert(clipboard==null && !ui.Btn("CopyDigits").IsVisible,"Copied malformed code");
                            Console.WriteLine("PASS grouped codes, clipboard, expiry, invalid data, disconnected and changed slots");
                            foreach(var slot in new[]{"phone","web"})
                            {
                                var waiting=await bridge.Request(slot,"invite",null);
                                ui.Display(waiting,slot,qr,true);
                                Assert(ui.Label("Digits").Text.Length==9,"Bad pairing code display");
                                copy();
                                Assert(clipboard==waiting.code,"Expected unformatted pairing code");
                                helper.StandardInput.WriteLine(waiting.code);
                                var identifier=await helper.StandardOutput.ReadLineAsync();
                                var pending=await bridge.Request(slot,"status",null);
                                Assert(pending.pending==identifier && identifier.Length==8,"Approval request not bound");
                                ui.Display(pending,slot,qr,true);
                                Assert(ui.Label("CopyDigitsLabel").Text=="复制编号","Pending code confused with device ID");
                                copy();
                                Assert(clipboard==identifier,"Wrong pending device ID copied");
                                Assert(ui.Btn("CancelPair").IsVisible,"Approval has no cancel action");
                                var paired=await bridge.Request(slot,"accept",identifier);
                                Assert(paired.paired==identifier,"Approval failed");
                                ui.Display(paired,slot,qr,true);
                                clipboard=null;
                                copy();
                                Assert(clipboard==identifier,"Wrong paired device ID copied");
                            }
                            status=await bridge.Request("phone","status",null);
                            Assert(status.pairings.Count==2,"Expected two isolated registrations");
                            ui.Display(await bridge.Request("web","status",null),"web",qr,true);
                            ui.Display(status,"phone",qr,true);
                            Capture(ui,output,"paired");
                            Assert(ui.Label("CopyDigitsLabel").Text=="复制编号","Label not reset after switch");
                            ui.Window.Width=ui.Window.MinWidth;
                            ui.Window.UpdateLayout();
                            var copyButton=ui.Btn("CopyDigits");
                            var right=copyButton.TranslatePoint(new Point(copyButton.ActualWidth,0),ui.Window).X;
                            Assert(right<ui.Window.ActualWidth-36 && copyButton.ActualWidth>=100,"Copy button overflows narrow window");
                            ui.Window.Width=832;
                            var cleared=await bridge.Request("web","reset",status.pairings["web"]);
                            Assert(cleared.paired==null && cleared.pairings.ContainsKey("phone"),"Independent revoke failed");
                            ui.Display(cleared,"web",qr,true);
                            Capture(ui,output,"web");
                            cleared.link="mismatch";
                            ui.Display(cleared,"web",qr,true);
                            Assert(!ui.Btn("PairButton").IsEnabled && !ui.Btn("OpenWeb").IsEnabled &&
                                ui.Get<Image>("QrCode").Source==null,"Invalid route enabled remote actions");
                            Console.WriteLine("PASS extracted gateway, local-only UI, QR, two approvals, independent revocation, mismatch");
                        }
                    }
                    finally
                    {
                        if (!helper.HasExited)
                        {
                            helper.StandardInput.Close();
                            if (!helper.WaitForExit(3500)) helper.Kill();
                        }
                    }
                }
            }
            finally
            {
                ui.Window.Close();
                var directory=new DirectoryInfo(temp);
                if (directory.Exists && directory.Parent.FullName==baseDir && directory.Name==name &&
                    (directory.Attributes & FileAttributes.ReparsePoint)==0) directory.Delete(true);
            }
        }
    }
}
