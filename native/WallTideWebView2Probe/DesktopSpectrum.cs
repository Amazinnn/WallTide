using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Vortice.DirectComposition;
using WallpaperMotion;

internal sealed class DesktopSpectrum : IDisposable
{
    private const string Page = "https://walltide-probe.invalid/spectrum.html";
    private readonly Form layer = new() { ShowInTaskbar = false, FormBorderStyle = FormBorderStyle.None };
    private IDCompositionDevice? composition;
    private IDCompositionTarget? target;
    private IDCompositionVisual? visual;
    private CoreWebView2CompositionController? controller;
    private object? rootVisual;
    private Rectangle bounds;
    private bool committed;
    private bool suspended;
    private bool needsRaise;
    private bool disposed;

    public async Task Open(CoreWebView2Environment environment, string assets, Action<string> failure, Action<bool, int> painted)
    {
        try
        {
            bounds = Screen.PrimaryScreen?.Bounds ?? throw new InvalidOperationException("找不到主屏显示器");
            DesktopSurface.Attach(layer.Handle, bounds);
            composition = DComp.DCompositionCreateDevice<IDCompositionDevice>(null!);
            composition.CreateTargetForHwnd(layer.Handle, true, out target).CheckError();
            visual = composition.CreateVisual();
            target.SetRoot(visual).CheckError();
            controller = await environment.CreateCoreWebView2CompositionControllerAsync(layer.Handle);
            rootVisual = Marshal.GetObjectForIUnknown(visual.NativePointer);
            controller.Bounds = new Rectangle(Point.Empty, bounds.Size);
            controller.DefaultBackgroundColor = Color.Transparent;
            controller.RootVisualTarget = rootVisual;
            composition.Commit().CheckError();
            var web = controller.CoreWebView2;
            web.SetVirtualHostNameToFolderMapping("walltide-probe.invalid", Path.GetFullPath(assets),
                CoreWebView2HostResourceAccessKind.Deny);
            web.NavigationStarting += (_, e) => e.Cancel = e.Uri != Page;
            web.NewWindowRequested += (_, e) => e.Handled = true;
            web.WebMessageReceived += (_, e) =>
            {
                if (e.Source != Page) return;
                using var message = JsonDocument.Parse(e.WebMessageAsJson);
                var data = message.RootElement;
                if (data.TryGetProperty("failure", out var error)) failure(error.GetString() ?? "频谱渲染失败");
                else if (data.TryGetProperty("active", out var active))
                    painted(active.GetBoolean(), data.GetProperty("opacity").GetInt32());
            };
            var loaded = new TaskCompletionSource<bool>();
            web.NavigationCompleted += (_, e) => loaded.TrySetResult(e.IsSuccess);
            await web.AddScriptToExecuteOnDocumentCreatedAsync("""
                const host = globalThis.chrome.webview;
                window.spectrumHost = {
                  listen(callback) { host.addEventListener('message', ({data}) => {
                    if (data.kind !== 'frame') return;
                    const frame = data.frame;
                    if (frame?.layout.colorMode === 'wallpaper' && frame.audio?.accent) frame.layout.color = frame.audio.accent;
                    callback(frame);
                  }) },
                  background(callback) { host.addEventListener('message', ({data}) => {
                    if (data.kind === 'background') callback(data.bytes ? Uint8Array.fromBase64(data.bytes).buffer : null);
                  }) },
                  painted(active, opacity) {
                    const step = Math.round(Math.max(0, Math.min(1, opacity)) * 40);
                    const key = Number(active) * 100 + step;
                    if (this.lastPaint !== key) {
                      this.lastPaint = key;
                      host.postMessage({ active, opacity: step });
                    }
                  },
                  failed(error) { host.postMessage({ failure: String(error) }) }
                };
                """);
            web.Navigate(Page);
            if (!await loaded.Task.WaitAsync(TimeSpan.FromSeconds(8)))
                throw new InvalidOperationException("频谱页面加载失败");
        }
        catch
        {
            Dispose();
            throw;
        }
    }

    public void Commit()
    {
        committed = true;
        DesktopSurface.RaiseBelowIcons(layer.Handle, bounds);
        ShowWindow(layer.Handle, 4);
        if (controller != null) controller.IsVisible = !suspended;
    }

    public void Suspend(bool value)
    {
        suspended = value;
        needsRaise = !value;
        if (value) Post(new { kind = "frame", frame = (object?)null });
        if (controller != null) controller.IsVisible = committed && !value;
    }

    public void Frame(JsonElement layout, JsonElement audio)
    {
        if (!committed || suspended) return;
        if (needsRaise)
        {
            DesktopSurface.RaiseBelowIcons(layer.Handle, bounds);
            needsRaise = false;
        }
        Post(new { kind = "frame", frame = new { layout, audio } });
    }

    public void Background(string? bytes) => Post(new { kind = "background", bytes });

    private void Post(object message) => controller?.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(message));

    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        if (controller != null)
        {
            controller.RootVisualTarget = null;
            controller.Close();
            controller = null;
        }
        if (rootVisual != null)
        {
            Marshal.ReleaseComObject(rootVisual);
            rootVisual = null;
        }
        visual?.Dispose();
        target?.Dispose();
        composition?.Dispose();
        layer.Dispose();
    }

    [DllImport("user32.dll")] private static extern bool ShowWindow(nint window, int command);
}
