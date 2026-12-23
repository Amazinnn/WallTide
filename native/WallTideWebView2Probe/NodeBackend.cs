using System.Buffers;
using System.Diagnostics;
using System.IO.Pipelines;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal sealed class NodeBackend : IDisposable
{
    private const int MaxMediaBytes = 512 * 1024 * 1024;
    private readonly Process process;
    private readonly Dictionary<int, (DesktopSpectrum view, JsonElement layout)> spectra = new();
    private readonly Dictionary<Guid, (int Id, string Request, CoreWebView2SharedBuffer Buffer)> uploads = new();
    private BrowserSession? browserSession;
    private int navigationGeneration;
    private bool closed;

    public NodeBackend(string root, string data, string? plugins, bool fixture)
    {
        string bundledNode = Path.Combine(AppContext.BaseDirectory, "node.exe");
        var start = new ProcessStartInfo(File.Exists(bundledNode) ? bundledNode : "node")
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            StandardInputEncoding = new UTF8Encoding(false),
            StandardOutputEncoding = Encoding.UTF8
        };
        start.Environment.Remove("ELECTRON_RUN_AS_NODE");
        if (fixture) start.Environment["WALLTIDE_FIXTURE_DESKTOP"] = "1";
        var motion = Path.Combine(AppContext.BaseDirectory, "wallpaper-motion", "WallpaperMotion.exe");
        if (File.Exists(motion)) start.Environment["WALLTIDE_MOTION_EXE"] = motion;
        start.ArgumentList.Add(Path.Combine(AppContext.BaseDirectory, "backend.cjs"));
        start.ArgumentList.Add(root);
        start.ArgumentList.Add(data);
        if (plugins != null) start.ArgumentList.Add(plugins);
        process = Process.Start(start) ?? throw new InvalidOperationException("Could not start the WallTide backend.");
    }

    public void Connect(WebView2 view, Form window, string assets, string sessionProfile, ResidentWindow resident, Func<string, bool> trustedSource)
    {
        var web = view.CoreWebView2;
        browserSession = new BrowserSession(sessionProfile);
        _ = Receive(web, assets, resident, trustedSource);
        resident.Revealed += openWallpaper =>
        {
            NotifyRenderer(web, "win:shown");
            if (openWallpaper) NotifyRenderer(web, "wallpaper:open-page");
        };
        web.NavigationStarting += (_, navigation) =>
        {
            if (!navigation.Cancel && trustedSource(navigation.Uri))
            {
                navigationGeneration++;
                ClearUploads();
                resident.NavigationStarted();
            }
        };
        web.NavigationCompleted += (_, navigation) =>
        {
            if (!navigation.IsSuccess || !trustedSource(web.Source)) return;
            Send("host:ready");
            resident.NavigationCompleted();
        };
        web.ProcessFailed += (_, error) =>
        {
            if (error.ProcessFailedKind is CoreWebView2ProcessFailedKind.BrowserProcessExited or
                CoreWebView2ProcessFailedKind.RenderProcessExited)
            {
                navigationGeneration++;
                ClearUploads();
            }
        };
        web.NewWindowRequested += (_, request) =>
        {
            request.Handled = true;
            try { OpenExternal(request.Uri); }
            catch (Exception error)
            {
                web.PostWebMessageAsJson(JsonSerializer.Serialize(new { @event = "app:error", payload = error.Message }));
            }
        };
        web.WebMessageReceived += (_, message) =>
        {
            if (closed || !trustedSource(message.Source)) return;
            string requestJson = message.WebMessageAsJson;
            using var json = JsonDocument.Parse(requestJson);
            var request = json.RootElement;
            if (request.ValueKind != JsonValueKind.Object ||
                !request.TryGetProperty("id", out var id) || !id.TryGetInt32(out int callId) ||
                !request.TryGetProperty("channel", out var channel) || channel.ValueKind != JsonValueKind.String) return;
            try
            {
                switch (channel.GetString())
                {
                    case "win:min": window.WindowState = FormWindowState.Minimized; break;
                    case "win:max": window.WindowState = window.WindowState == FormWindowState.Maximized
                        ? FormWindowState.Normal : FormWindowState.Maximized; break;
                    case "win:close": window.Close(); break;
                    case "win:zoom":
                        if (request.TryGetProperty("payload", out var zoom) && zoom.ValueKind == JsonValueKind.Number &&
                            zoom.TryGetInt32(out int step) && step is -1 or 0 or 1)
                            view.ZoomFactor = step == 0 ? 1 : Math.Clamp(view.ZoomFactor + step * 0.1, 0.3, 3);
                        break;
                    case "app:openExternal":
                        if (request.TryGetProperty("payload", out var payload) && payload.ValueKind == JsonValueKind.String)
                            OpenExternal(payload.GetString());
                        break;
                    case "download:save" when request.TryGetProperty("uploadLength", out var length):
                        if (!length.TryGetInt32(out int bytes) || bytes <= 0 || bytes > MaxMediaBytes)
                            throw new InvalidOperationException("无效的图片大小");
                        PrepareUpload(web, callId, requestJson, bytes);
                        return;
                    case "host:mediaReady":
                        FinishUpload(callId, request.GetProperty("payload"));
                        return;
                    case "download:pickDir":
                        using (var dialog = new FolderBrowserDialog
                        {
                            Description = "选择保存位置",
                            UseDescriptionForTitle = true
                        })
                        {
                            if (dialog.ShowDialog(window) == DialogResult.OK)
                            {
                                process.StandardInput.WriteLine(JsonSerializer.Serialize(new
                                { id = callId, channel = "download:setDir", payload = dialog.SelectedPath }));
                                return;
                            }
                        }
                        web.PostWebMessageAsJson(JsonSerializer.Serialize(new { id = callId, result = new { ok = false, canceled = true } }));
                        return;
                    default:
                        process.StandardInput.WriteLine(requestJson);
                        return;
                }
                if (!window.IsDisposed) web.PostWebMessageAsJson(JsonSerializer.Serialize(new { id = callId, result = (object?)null }));
            }
            catch (Exception error)
            {
                if (!closed && !window.IsDisposed)
                    web.PostWebMessageAsJson(JsonSerializer.Serialize(new { id = callId, error = error.Message }));
            }
        };
    }

    private void PrepareUpload(CoreWebView2 web, int id, string request, int length)
    {
        if (uploads.Values.Sum(upload => (long)upload.Buffer.Size) + length > MaxMediaBytes)
        {
            web.PostWebMessageAsJson(JsonSerializer.Serialize(new { uploadFallback = id }));
            return;
        }
        var token = Guid.NewGuid();
        CoreWebView2SharedBuffer? buffer = null;
        try
        {
            buffer = web.Environment.CreateSharedBuffer((ulong)length);
            web.PostSharedBufferToScript(buffer, CoreWebView2SharedBufferAccess.ReadWrite,
                JsonSerializer.Serialize(new { uploadId = id, uploadToken = token }));
            uploads.Add(token, (id, request, buffer));
        }
        catch (Exception error) when (error is NotImplementedException or COMException)
        {
            buffer?.Dispose();
            web.PostWebMessageAsJson(JsonSerializer.Serialize(new { uploadFallback = id }));
        }
    }

    private void FinishUpload(int id, JsonElement payload)
    {
        if (!payload.TryGetProperty("uploadToken", out var key) || !key.TryGetGuid(out var token) ||
            !uploads.TryGetValue(token, out var upload) || upload.Id != id) return;
        uploads.Remove(token);
        using var buffer = upload.Buffer;
        if (!payload.TryGetProperty("ready", out var ready) || ready.ValueKind != JsonValueKind.True)
            throw new InvalidOperationException("未收到图片数据");
        using var media = buffer.OpenStream();
        var input = process.StandardInput;
        try
        {
            input.WriteLine(upload.Request);
            input.Flush();
            media.CopyTo(input.BaseStream);
            input.BaseStream.Flush();
        }
        catch
        {
            // After a partial write the child cannot distinguish media from the next JSON message.
            if (!process.HasExited) process.Kill();
            throw;
        }
    }

    private void ClearUploads()
    {
        foreach (var upload in uploads.Values) upload.Buffer.Dispose();
        uploads.Clear();
    }

    private static void OpenExternal(string? url)
    {
        if (Uri.TryCreate(url, UriKind.Absolute, out var uri) &&
            (uri.Scheme == Uri.UriSchemeHttps || uri.Scheme == Uri.UriSchemeHttp))
            Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true })?.Dispose();
    }

    private void Send(string channel, object? payload = null)
    {
        if (!closed) process.StandardInput.WriteLine(JsonSerializer.Serialize(new { id = -1, channel, payload }));
    }

    private void NotifyRenderer(CoreWebView2 web, string name)
    {
        if (!closed) web.PostWebMessageAsJson(JsonSerializer.Serialize(new { @event = name }));
    }

    private async Task Receive(CoreWebView2 web, string assets, ResidentWindow resident, Func<string, bool> trustedSource)
    {
        var output = PipeReader.Create(process.StandardOutput.BaseStream,
            new StreamPipeReaderOptions(bufferSize: 64 * 1024, leaveOpen: true));
        try
        {
            while (await ReadMessage(output) is { } message && !closed)
            {
                using var document = JsonDocument.Parse(message);
                var payload = document.RootElement;
                if (payload.TryGetProperty("workbenchMedia", out var media))
                {
                    await PostMedia(web, output, payload, media, trustedSource);
                }
                else if (payload.TryGetProperty("hostCall", out var call))
                {
                    _ = HostRequest(call.GetInt32(), payload.GetProperty("method").GetString()!,
                        payload.GetProperty("payload").Clone(), web.Environment, assets, resident);
                }
                else if (payload.TryGetProperty("nativeEvent", out var nativeEvent))
                    NativeEvent(nativeEvent.GetString()!, payload.GetProperty("payload"));
                else if (payload.TryGetProperty("hostEvent", out var hostEvent))
                {
                    switch (hostEvent.GetString())
                    {
                        case "tray:update": resident.UpdateTray(payload, index => Send("host:tray", index)); break;
                        case "window:quit": resident.Quit(); break;
                        case "window:show": resident.Show(payload.GetProperty("openWallpaper").GetBoolean()); break;
                    }
                }
                else if (trustedSource(web.Source))
                    web.PostWebMessageAsJson(Encoding.UTF8.GetString(message));
            }
        }
        catch (Exception error) { if (!closed) Console.Error.WriteLine(error); }
        finally
        {
            await output.CompleteAsync();
            if (!closed) web.PostWebMessageAsJson("""{"event":"backend:exit"}""");
        }
    }

    private static async Task<byte[]?> ReadMessage(PipeReader output)
    {
        while (true)
        {
            var read = await output.ReadAsync();
            var buffer = read.Buffer;
            if (buffer.PositionOf((byte)'\n') is { } newline)
            {
                var message = buffer.Slice(0, newline).ToArray();
                output.AdvanceTo(buffer.GetPosition(1, newline));
                return message;
            }
            if (read.IsCompleted)
            {
                bool empty = buffer.IsEmpty;
                output.AdvanceTo(buffer.End);
                if (empty) return null;
                throw new EndOfStreamException("后台消息提前结束");
            }
            output.AdvanceTo(buffer.Start, buffer.End);
        }
    }

    private static async Task CopyMedia(PipeReader source, Stream destination, int length)
    {
        while (length > 0)
        {
            var read = await source.ReadAsync();
            var buffer = read.Buffer;
            if (read.IsCompleted && buffer.IsEmpty)
            {
                source.AdvanceTo(buffer.End);
                throw new EndOfStreamException("图片传输提前结束");
            }
            var chunk = buffer.Slice(0, Math.Min(length, buffer.Length));
            foreach (var segment in chunk) destination.Write(segment.Span);
            length -= (int)chunk.Length;
            source.AdvanceTo(chunk.End);
        }
    }

    private async Task PostMedia(CoreWebView2 web, PipeReader output, JsonElement payload, JsonElement media,
        Func<string, bool> trustedSource)
    {
        int length = media.GetProperty("length").GetInt32();
        if (length <= 0 || length > MaxMediaBytes) throw new InvalidDataException("无效的图片传输大小");
        if (!trustedSource(web.Source))
        {
            await CopyMedia(output, Stream.Null, length);
            return;
        }
        int generation = navigationGeneration;
        string field = media.GetProperty("field").GetString()!;
        bool wrapped = media.GetProperty("wrapped").GetBoolean();
        var message = payload.EnumerateObject().Where(property => property.Name != "workbenchMedia")
            .ToDictionary(property => property.Name, property => (object)property.Value);
        CoreWebView2SharedBuffer? shared = null;
        try { shared = web.Environment.CreateSharedBuffer((ulong)length); }
        catch (Exception error) when (error is NotImplementedException or COMException) { }
        using (shared)
        {
            using var stream = shared?.OpenStream() ?? new MemoryStream(length);
            await CopyMedia(output, stream, length);
            if (closed || generation != navigationGeneration || !trustedSource(web.Source)) return;
            if (shared != null)
            {
                try
                {
                    web.PostSharedBufferToScript(shared, CoreWebView2SharedBufferAccess.ReadOnly,
                        JsonSerializer.Serialize(new { message, field, wrapped }));
                    return;
                }
                catch (Exception error) when (error is NotImplementedException or COMException) { }
            }
            byte[] bytes;
            if (stream is MemoryStream memory) bytes = memory.GetBuffer();
            else
            {
                stream.Position = 0;
                bytes = new byte[length];
                stream.ReadExactly(bytes);
            }
            var encoded = new { walltideBytes = Convert.ToBase64String(bytes, 0, length) };
            if (wrapped)
            {
                var fields = payload.GetProperty(field).EnumerateObject()
                    .ToDictionary(property => property.Name, property => (object)property.Value);
                fields["bytes"] = encoded;
                message[field] = fields;
            }
            else message[field] = encoded;
            web.PostWebMessageAsJson(JsonSerializer.Serialize(message));
        }
    }

    private async Task HostRequest(int id, string method, JsonElement args, CoreWebView2Environment environment, string assets, ResidentWindow resident)
    {
        try
        {
            object? result = null;
            switch (method)
            {
                case "startup:get": result = resident.StartupSettings(); break;
                case "startup:set": result = resident.SetLoginEnabled(args.GetProperty("enabled").GetBoolean()); break;
                case "shell:openFolder":
                    Process.Start(new ProcessStartInfo(args.GetProperty("directory").GetString()!) { UseShellExecute = true })?.Dispose();
                    break;
                case "browser:text":
                    var page = await browserSession!.Fetch(args.GetProperty("url").GetString()!,
                        null, 16 * 1024 * 1024, args.TryGetProperty("timeout", out var timeout) ? timeout.GetInt32() : 10000,
                        args.GetProperty("proxy").GetString());
                    result = new { text = Encoding.UTF8.GetString(page.Bytes), status = page.Status };
                    break;
                case "browser:bytes":
                    var bytes = await browserSession!.Fetch(args.GetProperty("url").GetString()!,
                        args.TryGetProperty("home", out var home) ? home.GetString() : null,
                        args.TryGetProperty("maxBytes", out var limit) ? limit.GetInt32() : 64 * 1024 * 1024, 120000,
                        args.GetProperty("proxy").GetString());
                    result = new { bytes = new { walltideBytes = Convert.ToBase64String(bytes.Bytes) },
                        contentType = bytes.ContentType, status = bytes.Status };
                    break;
                case "spectrum:create":
                    int spectrumId = args.GetProperty("id").GetInt32();
                    var spectrum = new DesktopSpectrum();
                    await spectrum.Open(environment, assets,
                        error => Send("host:spectrumError", new { id = spectrumId, error }),
                        (active, opacity) => Send("host:spectrumPainted", new { id = spectrumId, active, opacity }));
                    if (closed) spectrum.Dispose();
                    else spectra.Add(spectrumId, (spectrum, args.GetProperty("layout").Clone()));
                    break;
                default: throw new NotSupportedException(method);
            }
            if (!closed) process.StandardInput.WriteLine(JsonSerializer.Serialize(new { hostReply = id, result }));
        }
        catch (Exception error)
        {
            if (!closed) process.StandardInput.WriteLine(JsonSerializer.Serialize(new { hostReply = id, error = error.Message }));
        }
    }

    private void NativeEvent(string name, JsonElement args)
    {
        int id = args.GetProperty("id").GetInt32();
        if (!spectra.TryGetValue(id, out var spectrum)) return;
        try
        {
            switch (name)
            {
                case "spectrum:commit": spectrum.view.Commit(); break;
                case "spectrum:frame": spectrum.view.Frame(spectrum.layout, args.GetProperty("audio")); break;
                case "spectrum:suspend": spectrum.view.Suspend(args.GetProperty("suspended").GetBoolean()); break;
                case "spectrum:background":
                    var bytes = args.GetProperty("bytes");
                    spectrum.view.Background(bytes.ValueKind == JsonValueKind.Object ? bytes.GetProperty("walltideBytes").GetString() : null);
                    break;
                case "spectrum:dispose": spectra.Remove(id); spectrum.view.Dispose(); break;
            }
        }
        catch (Exception error)
        {
            Send("host:spectrumError", new { id, error = error.Message });
        }
    }

    public void Dispose()
    {
        closed = true;
        ClearUploads();
        foreach (var spectrum in spectra.Values) spectrum.view.Dispose();
        browserSession?.Dispose();
        process.StandardInput.Close();
        if (!process.WaitForExit(2000)) process.Kill();
        process.Dispose();
    }
}
