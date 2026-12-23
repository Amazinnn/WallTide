using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal sealed class BrowserSession(string profileDirectory) : IDisposable
{
    internal record Resource(byte[] Bytes, string? ContentType, int Status);
    private readonly Form window = new() { ShowInTaskbar = false };
    private readonly SemaphoreSlim queue = new(1);
    private readonly CancellationTokenSource lifetime = new();
    private WebView2? browser;
    private string? browserProxy;
    private Task browserExited = Task.CompletedTask;
    private EventHandler<CoreWebView2DownloadStartingEventArgs>? downloadRequest;

    public async Task<Resource> Fetch(string url, string? home, int maxBytes, int timeout, string? proxy)
    {
        string? proxyEndpoint = ProxyEndpoint(proxy);
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
        deadline.CancelAfter(Math.Clamp(timeout, 500, 120000));
        var token = deadline.Token;
        await queue.WaitAsync(token);
        try
        {
            await EnsureBrowser(proxyEndpoint, token);
            if (home != null) await Navigate(home, 0, token);
            return await Navigate(url, Math.Clamp(maxBytes, 1, 128 * 1024 * 1024), token);
        }
        finally { queue.Release(); }
    }

    private static string? ProxyEndpoint(string? proxy)
    {
        if (string.IsNullOrWhiteSpace(proxy)) return null;
        string address = proxy.Trim();
        if (!address.Contains("://", StringComparison.Ordinal)) address = "http://" + address;
        if (!Uri.TryCreate(address, UriKind.Absolute, out var uri) || !uri.IsWellFormedOriginalString() ||
            uri.Scheme is not ("http" or "https" or "socks4" or "socks5") ||
            uri.HostNameType == UriHostNameType.Unknown || uri.UserInfo.Length != 0 ||
            uri.AbsolutePath != "/" || uri.Query.Length != 0 || uri.Fragment.Length != 0 ||
            uri.Host.Any(c => char.IsWhiteSpace(c) || c is '"' or ',' or ';' or '='))
            throw new ArgumentException("会话代理地址无效");
        return uri.GetComponents(UriComponents.SchemeAndServer, UriFormat.UriEscaped);
    }

    private async Task EnsureBrowser(string? proxy, CancellationToken token)
    {
        if (browser != null)
        {
            if (browserProxy == proxy && !browserExited.IsCompleted) return;
            window.Controls.Remove(browser);
            browser.Dispose();
            browser = null;
        }
        // Keep the existing session profile and wait for WebView2 to release it before changing options.
        await browserExited.WaitAsync(token);
        var options = new CoreWebView2EnvironmentOptions(
            additionalBrowserArguments: proxy == null ? "" : "--proxy-server=" + proxy);
        var environment = await CoreWebView2Environment.CreateAsync(
            userDataFolder: profileDirectory, options: options).WaitAsync(token);
        var candidate = new WebView2 { Dock = DockStyle.Fill };
        window.Controls.Add(candidate);
        _ = window.Handle;
        try { await candidate.EnsureCoreWebView2Async(environment).WaitAsync(token); }
        catch
        {
            window.Controls.Remove(candidate);
            candidate.Dispose();
            throw;
        }
        browser = candidate;
        browserProxy = proxy;
        uint processId = browser.CoreWebView2.BrowserProcessId;
        var exited = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        browserExited = exited.Task;
        environment.BrowserProcessExited += OnBrowserExited;
        void OnBrowserExited(object? sender, CoreWebView2BrowserProcessExitedEventArgs args)
        {
            if (args.BrowserProcessId != processId) return;
            environment.BrowserProcessExited -= OnBrowserExited;
            exited.TrySetResult();
        }

        browser.CoreWebView2.NewWindowRequested += (_, e) => e.Handled = true;
        browser.CoreWebView2.DownloadStarting += (sender, e) =>
        {
            if (downloadRequest == null) e.Cancel = true;
            else downloadRequest(sender, e);
        };
    }

    private async Task<Resource> Navigate(string address, int maxBytes, CancellationToken token)
    {
        if (!Uri.TryCreate(address, UriKind.Absolute, out var requested) || !IsWebUrl(requested))
            throw new ArgumentException("无效的会话资源地址");
        var web = browser!.CoreWebView2;
        var result = new TaskCompletionSource<Resource>(TaskCreationOptions.RunContinuationsAsynchronously);
        string current = requested.AbsoluteUri;
        ulong? navigationId = null;
        bool receiving = false;
        bool navigationAborted = false;
        string? downloadFile = null;
        int responseStatus = 200;
        CoreWebView2DownloadOperation? download = null;
        void Starting(object? _sender, CoreWebView2NavigationStartingEventArgs e)
        {
            if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out var target) || !IsWebUrl(target))
            {
                e.Cancel = true;
                return;
            }
            if (navigationId.HasValue ? navigationId.Value != e.NavigationId : target.AbsoluteUri != current)
            {
                e.Cancel = true;
                return;
            }
            navigationId = e.NavigationId;
            current = target.AbsoluteUri;
        }
        void Completed(object? _sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            if (e.NavigationId != navigationId || receiving) return;
            // The navigation can end before WebView2 reports the attachment as a download.
            if (maxBytes > 0 && e.HttpStatusCode < 400 && e.WebErrorStatus == CoreWebView2WebErrorStatus.ConnectionAborted)
            {
                navigationAborted = true;
                return;
            }
            if (!e.IsSuccess)
                result.TrySetException(new IOException(e.HttpStatusCode >= 400 ? "HTTP " + e.HttpStatusCode : e.WebErrorStatus.ToString()));
            else if (maxBytes == 0)
                result.TrySetResult(new Resource([], null, e.HttpStatusCode));
        }
        async void Response(object? _sender, CoreWebView2WebResourceResponseReceivedEventArgs e)
        {
            if (maxBytes == 0 || navigationId == null || e.Request.Uri != current || receiving || e.Response.StatusCode is >= 300 and < 400)
                return;
            receiving = true;
            try
            {
                if (e.Response.StatusCode is < 200 or >= 300) throw new IOException("HTTP " + e.Response.StatusCode);
                responseStatus = e.Response.StatusCode;
                var headers = e.Response.Headers;
                string? contentType = headers.Contains("Content-Type") ? headers.GetHeader("Content-Type") : null;
                if ((headers.Contains("Content-Disposition") &&
                     headers.GetHeader("Content-Disposition").StartsWith("attachment", StringComparison.OrdinalIgnoreCase)) ||
                    contentType?.StartsWith("application/octet-stream", StringComparison.OrdinalIgnoreCase) == true)
                {
                    receiving = false;
                    return;
                }
                using var stream = await e.Response.GetContentAsync().WaitAsync(token) ?? throw new IOException("会话响应没有内容");
                using var bytes = new MemoryStream();
                var buffer = new byte[65536];
                for (int count; (count = await stream.ReadAsync(buffer, token)) != 0;)
                {
                    if (bytes.Length + count > maxBytes) throw new IOException("会话响应超过字节上限");
                    bytes.Write(buffer, 0, count);
                }
                result.TrySetResult(new Resource(bytes.ToArray(), contentType, responseStatus));
            }
            catch (Exception error) { result.TrySetException(error); }
        }

        void DownloadStarting(object? _sender, CoreWebView2DownloadStartingEventArgs e)
        {
            e.Cancel = true;
            if (maxBytes == 0 || navigationId == null || e.DownloadOperation.Uri != current ||
                download != null || result.Task.IsCompleted) return;
            var operation = e.DownloadOperation;
            if (operation.TotalBytesToReceive > (ulong)maxBytes)
            {
                result.TrySetException(new IOException("会话响应超过字节上限"));
                return;
            }
            receiving = true;
            download = operation;
            downloadFile = Path.Combine(Path.GetTempPath(), "walltide-" + Guid.NewGuid().ToString("N") + ".tmp");
            e.ResultFilePath = downloadFile;
            e.Handled = true;
            e.Cancel = false;
            operation.BytesReceivedChanged += DownloadProgress;
            operation.StateChanged += DownloadState;
        }

        void DownloadProgress(object? _sender, object _args)
        {
            if (download!.BytesReceived > maxBytes)
            {
                result.TrySetException(new IOException("会话响应超过字节上限"));
                download.Cancel();
            }
        }

        async void DownloadState(object? _sender, object _args)
        {
            try
            {
                if (download!.State == CoreWebView2DownloadState.Interrupted)
                    throw new IOException("会话下载失败：" + download.InterruptReason);
                if (download.State != CoreWebView2DownloadState.Completed) return;
                if (new FileInfo(downloadFile!).Length > maxBytes)
                    throw new IOException("会话响应超过字节上限");
                var bytes = await File.ReadAllBytesAsync(downloadFile!, token);
                result.TrySetResult(new Resource(bytes, download.MimeType, responseStatus));
            }
            catch (Exception error) { result.TrySetException(error); }
        }

        web.NavigationStarting += Starting;
        web.NavigationCompleted += Completed;
        web.WebResourceResponseReceived += Response;
        downloadRequest = DownloadStarting;
        try
        {
            web.Navigate(current);
            return await result.Task.WaitAsync(token);
        }
        catch (OperationCanceledException) when (navigationAborted && !receiving && !lifetime.IsCancellationRequested)
        {
            throw new IOException(CoreWebView2WebErrorStatus.ConnectionAborted.ToString());
        }
        finally
        {
            web.NavigationStarting -= Starting;
            web.NavigationCompleted -= Completed;
            web.WebResourceResponseReceived -= Response;
            downloadRequest = null;
            if (download != null)
            {
                download.BytesReceivedChanged -= DownloadProgress;
                download.StateChanged -= DownloadState;
                if (download.State == CoreWebView2DownloadState.InProgress) download.Cancel();
                DeleteTemporaryFile(downloadFile!);
                DeleteTemporaryFile(downloadFile! + ".crdownload");
            }
            web.Stop();
        }
    }

    private static void DeleteTemporaryFile(string file)
    {
        try { File.Delete(file); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    private static bool IsWebUrl(Uri uri) =>
        (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps) && uri.UserInfo.Length == 0;

    public void Dispose()
    {
        lifetime.Cancel();
        window.Dispose();
        lifetime.Dispose();
    }
}
