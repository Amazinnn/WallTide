using System.Diagnostics;
using System.Drawing.Imaging;
using System.Text;
using System.Text.Json;

namespace WallpaperMotion;

internal sealed record Request(int Id, string Type, string? From = null, string? To = null, string Fill = "fill", string? FromFill = null,
    string Style = "fade", int DurationMs = 2000, VisualOptions? Visual = null, string? Image = null,
    bool Enabled = false, bool Waveform = false, int SourcePid = 0, long Texture = 0, int Width = 0, int Height = 0,
    double RecordOpacity = 0, bool KeepSharp = false);

internal sealed record VisualOptions(bool Enabled = false, string Shape = "bars");

internal sealed class Transition : IDisposable
{
    public Request Request { get; }
    public Bitmap From { get; }
    public Bitmap To { get; }
    public Bitmap? StrongBlur { get; }
    public Bitmap? SoftBlur { get; }
    public Color FromColor { get; }
    public Color ToColor { get; }
    public Stopwatch Elapsed { get; } = Stopwatch.StartNew();
    public bool Reported { get; set; }
    private readonly Bitmap? incoming;

    public Transition(Request request, Bitmap from, Bitmap to, Bitmap? strongBlur, Bitmap? softBlur, Color fromColor, Color toColor)
    {
        Request = request;
        From = from;
        To = to;
        StrongBlur = strongBlur;
        SoftBlur = softBlur;
        FromColor = fromColor;
        ToColor = toColor;
        if (strongBlur != null && softBlur != null)
            incoming = new Bitmap(to.Width, to.Height, PixelFormat.Format32bppPArgb);
    }

    public float Draw(Graphics graphics)
    {
        float fraction = Math.Clamp((float)Elapsed.ElapsedMilliseconds / Math.Max(1, Request.DurationMs), 0, 1);
        float eased = fraction * fraction * (3 - 2 * fraction);
        if (fraction < 1) Scene.Blend(graphics, From, 1);
        if (StrongBlur != null && SoftBlur != null && incoming != null && fraction < 1)
        {
            // Draw the incoming image first, then mix progressively less blur above it.
            // Two resolved blur levels keep the end of the transition smooth.
            using (var layer = Graphics.FromImage(incoming))
            {
                Scene.Blend(layer, To, 1);
                if (eased < 0.55f)
                {
                    Scene.Blend(layer, SoftBlur, 1);
                    Scene.Blend(layer, StrongBlur, 1 - eased / 0.55f);
                }
                else Scene.Blend(layer, SoftBlur, (1 - eased) / 0.45f);
            }
            Scene.Blend(graphics, incoming, eased);
        }
        else Scene.Blend(graphics, To, eased);
        return fraction;
    }

    public void Dispose()
    {
        From.Dispose();
        To.Dispose();
        StrongBlur?.Dispose();
        SoftBlur?.Dispose();
        incoming?.Dispose();
    }
}

internal sealed class Engine : ApplicationContext
{
    private static readonly JsonSerializerOptions json = new(JsonSerializerDefaults.Web);
    private readonly Control dispatch = new();
    private readonly System.Windows.Forms.Timer timer = new() { Interval = 33 };
    private readonly AudioSpectrum audio = new();
    private DesktopSurface? surface;
    private DesktopSurface.SpectrumProbe? benchmark;
    private Bitmap? frame;
    private Bitmap? recordSharp;
    private Bitmap? recordBlur;
    private string? recordImage;
    private string recordFill = "fill";
    private bool recordKeepSharp;
    private int recordOpacity;
    private int presentedRecordOpacity = -1;
    private Transition? transition;
    private VisualOptions visual = new();
    private Color accent = Color.LightSkyBlue;
    private bool previewAudio;
    private bool previewWaveform;
    private bool suspended;
    private bool painted;
    private bool basePresented;
    private long lastBands;
    private string? lastAudioError;

    public Engine()
    {
        _ = dispatch.Handle;
        timer.Tick += (_, _) => Tick();
        timer.Start();
        _ = Task.Run(ReadInput);
        Send(new { type = "ready" });
    }

    private async Task ReadInput()
    {
        try
        {
            while (await Console.In.ReadLineAsync() is { } line)
            {
                Request? request;
                try { request = JsonSerializer.Deserialize<Request>(line, json); }
                catch (JsonException) { continue; }
                if (request != null) dispatch.BeginInvoke(() => Run(request));
            }
            if (!dispatch.IsDisposed) dispatch.BeginInvoke(ExitThread);
        }
        catch (InvalidOperationException) { }
    }

    private void Run(Request request)
    {
        try
        {
            switch (request.Type)
            {
                case "transition":
                    BeginTransition(request);
                    return;
                case "cancel":
                case "clear":
                    ClearTransition();
                    if (!visual.Enabled) ReleaseSurface();
                    else Tick();
                    break;
                case "visual":
                    var next = request.Visual ?? new();
                    if (next.Enabled && !suspended) EnsureSurface();
                    surface?.ClearSpectrum();
                    bool wasRecord = visual.Enabled && visual.Shape == "record-ring";
                    visual = next;
                    if (wasRecord && (!next.Enabled || next.Shape != "record-ring"))
                    {
                        recordImage = null;
                        recordOpacity = 0;
                        ResetRecordBitmaps();
                        if (next.Enabled && !suspended) PresentRecordBase();
                    }
                    TrySetAccent(request.Image);
                    if (!visual.Enabled && transition == null) ReleaseSurface();
                    break;
                case "probeSpectrum":
                    DesktopSurface.ProbeSpectrum(request.SourcePid, request.Texture, request.Width, request.Height);
                    break;
                case "benchmarkSpectrum":
                    benchmark ??= new DesktopSurface.SpectrumProbe();
                    benchmark.Copy(request.SourcePid, request.Texture, request.Width, request.Height);
                    break;
                case "spectrumFrame":
                    if (!suspended && visual.Enabled)
                    {
                        EnsureSurface();
                        recordOpacity = (int)Math.Round(Math.Clamp(request.RecordOpacity, 0, 1) * 40);
                        PresentRecordBase();
                        surface!.PresentSpectrum(request.SourcePid, request.Texture, request.Width, request.Height);
                    }
                    break;
                case "recordOpacity":
                    if (!suspended && visual.Enabled && visual.Shape == "record-ring")
                    {
                        recordOpacity = (int)Math.Round(Math.Clamp(request.RecordOpacity, 0, 1) * 40);
                        PresentRecordBase();
                    }
                    break;
                case "clearSpectrum":
                    surface?.ClearSpectrum();
                    recordOpacity = 0;
                    PresentRecordBase();
                    break;
                case "recordBackground":
                    if (!visual.Enabled || visual.Shape != "record-ring") break;
                    recordImage = request.Image;
                    recordFill = request.Fill;
                    recordKeepSharp = request.KeepSharp;
                    ResetRecordBitmaps();
                    if (!suspended && recordKeepSharp) EnsureSurface();
                    PresentRecordBase();
                    break;
                case "accent":
                    TrySetAccent(request.Image);
                    break;
                case "audio":
                    previewAudio = request.Enabled;
                    previewWaveform = request.Waveform;
                    break;
                case "suspend":
                    suspended = request.Enabled;
                    if (suspended)
                    {
                        recordOpacity = 0;
                        if (transition is { Reported: false } active)
                        {
                            active.Reported = true;
                            Reply(active.Request.Id);
                        }
                        ClearTransition();
                        ReleaseSurface();
                    }
                    else if (visual.Enabled && visual.Shape == "record-ring" && recordKeepSharp)
                    {
                        EnsureSurface();
                        PresentRecordBase();
                    }
                    break;
                case "quit":
                    Reply(request.Id);
                    ExitThread();
                    return;
                default:
                    throw new ArgumentException("未知的动效命令");
            }
            Reply(request.Id);
        }
        catch (Exception error) { Reply(request.Id, error.Message); }
    }

    private void TrySetAccent(string? image)
    {
        try { accent = Scene.Accent(image); }
        catch (Exception) when (!string.IsNullOrEmpty(image)) { accent = Color.LightSkyBlue; }
    }

    private void BeginTransition(Request request)
    {
        if (string.IsNullOrWhiteSpace(request.From) || string.IsNullOrWhiteSpace(request.To))
            throw new ArgumentException("转场需要两张本地图");
        if (suspended) { Reply(request.Id); return; }
        EnsureSurface();

        Bitmap? start = null, end = null, strong = null, soft = null;
        try
        {
            start = Scene.Prepare(request.From, request.FromFill ?? request.Fill, surface!.Size, surface.ScreenBounds);
            end = Scene.Prepare(request.To, request.Fill, surface.Size, surface.ScreenBounds);
            if (request.Style == "blur")
            {
                strong = Scene.Blur(end, 44);
                soft = Scene.Blur(end, 132);
            }
            var firstColor = Scene.Accent(request.From);
            var secondColor = Scene.Accent(request.To);
            ClearTransition();
            transition = new Transition(request, start, end, strong, soft, firstColor, secondColor);
        }
        catch
        {
            start?.Dispose();
            end?.Dispose();
            strong?.Dispose();
            soft?.Dispose();
            if (!visual.Enabled && transition == null) ReleaseSurface();
            throw;
        }
    }

    private void EnsureSurface()
    {
        Rectangle bounds = Screen.PrimaryScreen?.Bounds ?? throw new InvalidOperationException("找不到主屏");
        if (surface?.ScreenBounds == bounds) return;
        ReleaseSurface();
        surface = new DesktopSurface(bounds);
        frame = new Bitmap(surface.Size.Width, surface.Size.Height, PixelFormat.Format32bppPArgb);
    }

    private void ResetRecordBitmaps()
    {
        recordSharp?.Dispose();
        recordBlur?.Dispose();
        recordSharp = recordBlur = null;
        presentedRecordOpacity = -1;
    }

    private void PresentRecordBase()
    {
        if (suspended || transition != null || surface == null || frame == null) return;
        int opacity = recordImage == null ? 0 : recordOpacity;
        if (basePresented && presentedRecordOpacity == opacity) return;
        if (recordImage != null && (opacity > 0 || recordKeepSharp) && recordSharp == null)
        {
            try { recordSharp = Scene.Prepare(recordImage, recordFill, surface.Size, surface.ScreenBounds); }
            catch (Exception error) when (error is ArgumentException or IOException or System.Runtime.InteropServices.ExternalException)
            {
                recordImage = null;
                opacity = 0;
            }
        }
        using (var graphics = Graphics.FromImage(frame))
        {
            graphics.Clear(Color.Transparent);
            if (recordSharp != null && (opacity > 0 || recordKeepSharp))
            {
                Scene.Blend(graphics, recordSharp, 1);
                if (opacity > 0)
                {
                    recordBlur ??= Scene.Blur(recordSharp, Math.Max(40, surface.Size.Width / 24));
                    Scene.Blend(graphics, recordBlur, opacity / 40f);
                }
            }
        }
        surface.Present(frame);
        basePresented = true;
        presentedRecordOpacity = opacity;
    }

    private void Tick()
    {
        try
        {
            float[] bands = audio.Update(!suspended && (visual.Enabled || previewAudio));
            if (audio.Error != lastAudioError)
            {
                lastAudioError = audio.Error;
                Send(new { type = "audioStatus", error = lastAudioError });
            }
            Color color = ResolveColor(transition);
            if ((previewAudio || visual.Enabled) && Environment.TickCount64 - lastBands >= 28)
            {
                lastBands = Environment.TickCount64;
                (string? waveform, float waveformPeak) = !suspended &&
                    (visual.Enabled && visual.Shape is ("kaleidoscope" or "cover-wave") || previewAudio && previewWaveform)
                    ? audio.ReadWaveform() : (null, 0);
                Send(new
                {
                    type = "bands", bands, generation = audio.Generation,
                    waveform, waveformPeak,
                    accent = $"#{color.R:x2}{color.G:x2}{color.B:x2}"
                });
            }
            if (suspended || (!visual.Enabled && transition == null)) return;
            if (transition == null)
            {
                if (painted)
                {
                    presentedRecordOpacity = -1;
                    PresentRecordBase();
                    painted = false;
                }
                return;
            }
            float fraction;
            using (var graphics = Graphics.FromImage(frame!))
            {
                graphics.Clear(Color.Transparent);
                fraction = transition?.Draw(graphics) ?? 0;
            }
            surface!.Present(frame!);
            basePresented = true;
            painted = transition != null;
            if (transition is { Reported: false } finished && fraction >= 1)
            {
                finished.Reported = true;
                Reply(finished.Request.Id);
            }
        }
        catch (Exception error)
        {
            ClearTransition(error.Message);
            ReleaseSurface();
            visual = visual with { Enabled = false };
            Send(new { type = "failure", error = error.Message });
        }
    }

    private Color ResolveColor(Transition? active) => active == null
        ? accent
        : Scene.Mix(active.FromColor, active.ToColor, Math.Clamp(
            (double)active.Elapsed.ElapsedMilliseconds / Math.Max(1, active.Request.DurationMs), 0, 1));

    private void ClearTransition(string? error = null)
    {
        if (transition is not { } previous) return;
        transition = null;
        if (!previous.Reported) Reply(previous.Request.Id, error ?? "转场已取消");
        previous.Dispose();
    }

    private void ReleaseSurface()
    {
        ResetRecordBitmaps();
        frame?.Dispose();
        frame = null;
        surface?.Dispose();
        surface = null;
        painted = false;
        basePresented = false;
    }

    private static void Reply(int id, string? error = null) => Send(new { type = "result", id, ok = error == null, error });
    private static void Send(object message) => Console.WriteLine(JsonSerializer.Serialize(message, json));

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            timer.Dispose();
            audio.Dispose();
            benchmark?.Dispose();
            ClearTransition();
            ReleaseSurface();
            dispatch.Dispose();
        }
        base.Dispose(disposing);
    }
}

internal static class Program
{
    [STAThread]
    private static void Main()
    {
        Console.InputEncoding = Encoding.UTF8;
        Console.OutputEncoding = Encoding.UTF8;
        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        using var engine = new Engine();
        Application.Run(engine);
    }
}
