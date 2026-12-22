using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Vortice.DirectComposition;
using WallpaperMotion;

internal static class SpectrumProbe
{
    private const string Page = "https://walltide-probe.invalid/spectrum.html";

    public static int Run(string assets, string profile, bool live)
    {
        using var window = new Form { ShowInTaskbar = false, FormBorderStyle = FormBorderStyle.None };
        _ = window.Handle;
        int exit = 0;
        window.BeginInvoke(async () =>
        {
            try { await Render(window, assets, profile, live); }
            catch (Exception error) { Console.Error.WriteLine(error); exit = 1; }
            finally { Application.ExitThread(); }
        });
        Application.Run();
        return exit;
    }

    private static async Task Render(Form window, string assets, string profile, bool live)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        CancellationToken token = deadline.Token;
        Rectangle bounds = Screen.PrimaryScreen?.Bounds ?? throw new InvalidOperationException("No primary display.");
        nint desktop = DesktopSurface.Attach(window.Handle, bounds);
        using var composition = DComp.DCompositionCreateDevice<IDCompositionDevice>(null!);
        composition.CreateTargetForHwnd(window.Handle, true, out var target).CheckError();
        using var desktopTarget = target;
        using var visual = composition.CreateVisual();
        desktopTarget.SetRoot(visual).CheckError();
        var environment = await CoreWebView2Environment.CreateAsync(userDataFolder: profile).WaitAsync(token);
        var controller = await environment.CreateCoreWebView2CompositionControllerAsync(window.Handle).WaitAsync(token);
        object rootVisual = Marshal.GetObjectForIUnknown(visual.NativePointer);
        try
        {
            controller.Bounds = new Rectangle(Point.Empty, bounds.Size);
            controller.DefaultBackgroundColor = Color.Transparent;
            controller.RootVisualTarget = rootVisual;
            composition.Commit().CheckError();
            var web = controller.CoreWebView2;
            web.SetVirtualHostNameToFolderMapping("walltide-probe.invalid", Path.GetFullPath(assets),
                CoreWebView2HostResourceAccessKind.Deny);
            web.NavigationStarting += (_, navigation) => navigation.Cancel = navigation.Uri != Page;
            web.NewWindowRequested += (_, request) => request.Handled = true;
            var loaded = new TaskCompletionSource<bool>();
            web.NavigationCompleted += (_, navigation) => loaded.TrySetResult(navigation.IsSuccess);
            var frames = new List<double>();
            var playback = Stopwatch.StartNew();
            bool active = false;
            string? problem = null;
            web.WebMessageReceived += (_, message) =>
            {
                if (message.Source != Page) return;
                using var document = JsonDocument.Parse(message.WebMessageAsJson);
                var data = document.RootElement;
                if (data.TryGetProperty("error", out var error)) problem = error.GetString();
                if (!data.TryGetProperty("active", out var state)) return;
                active = state.GetBoolean();
                if (active) frames.Add(playback.Elapsed.TotalMilliseconds);
            };
            await web.AddScriptToExecuteOnDocumentCreatedAsync("""
                const host = globalThis.chrome.webview;
                window.spectrumHost = {
                  listen(callback) { host.addEventListener('message', event => callback(event.data)) },
                  background(callback) { callback(null) },
                  painted(active) { host.postMessage({active}) },
                  failed(error) { host.postMessage({error}) }
                };
                """).WaitAsync(token);
            web.Navigate(Page);
            if (!await loaded.Task.WaitAsync(token)) throw new InvalidOperationException("Spectrum page did not load.");
            ShowWindow(window.Handle, 4);
            controller.IsVisible = true;
            if (GetParent(window.Handle) != desktop || !IsWindowVisible(window.Handle))
                throw new InvalidOperationException("Spectrum compositor is not attached to the desktop.");

            var layout = new { enabled = true, shape = "bars", colorMode = "fixed", color = "#8bd5ff",
                x = 0.5, y = 0.82, size = 0.42, sensitivity = 1 };
            using var audio = live ? new AudioSpectrum() : null;
            var bands = new float[32];
            async Task Feed(int samples, bool silence)
            {
                for (int i = 0; i < samples; i++)
                {
                    if (problem != null) throw new InvalidOperationException(problem);
                    if (audio != null)
                    {
                        audio.Update(!silence).CopyTo(bands, 0);
                        if (audio.Error != null) throw new InvalidOperationException(audio.Error);
                    }
                    else
                    {
                        for (int j = 0; j < bands.Length; j++)
                            bands[j] = silence ? 0 : (float)(Math.Exp(-j / 12.0) * (0.55 + 0.2 * Math.Sin(i / 3.0 + j)));
                    }
                    web.PostWebMessageAsJson(JsonSerializer.Serialize(new { layout, audio = new { bands, generation = 1 } }));
                    await Task.Delay(33, token);
                }
            }
            await Feed(live ? 180 : 80, false);
            if (frames.Count < 10) throw new InvalidOperationException("Did not receive a sustained stream of active frames.");
            double[] intervals = frames.Zip(frames.Skip(1), (a, b) => b - a).Order().ToArray();
            await Feed(50, true);
            if (active) throw new InvalidOperationException("Spectrum stayed active during silence.");
            web.PostWebMessageAsJson("null");
            controller.IsVisible = false;
            Console.WriteLine(JsonSerializer.Serialize(new
            {
                runtime = environment.BrowserVersionString, desktopAttached = true, width = bounds.Width, height = bounds.Height,
                source = live ? "WASAPI" : "synthetic", frameIntervals = intervals.Length,
                frameP95Ms = Math.Round(intervals[(int)Math.Ceiling(intervals.Length * 0.95) - 1], 1),
                silenceInactive = true
            }));
        }
        finally
        {
            controller.RootVisualTarget = null;
            controller.Close();
            Marshal.ReleaseComObject(rootVisual);
        }
    }

    [DllImport("user32.dll")] private static extern bool ShowWindow(nint window, int command);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(nint window);
    [DllImport("user32.dll")] private static extern nint GetParent(nint window);
}
