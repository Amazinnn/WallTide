using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal sealed class BrowserSession(CoreWebView2Environment environment) : IDisposable
{
    internal record Resource(byte[] Bytes, string? ContentType, int Status);
    private readonly Form window = new() { ShowInTaskbar = false };
    private readonly SemaphoreSlim queue = new(1);
    private WebView2? browser;

    public async Task<Resource> Fetch(string url, string? home, int maxBytes, int timeout)
    {
        using var deadline = new CancellationTokenSource(Math.Clamp(timeout, 500, 60000));
        var token = deadline.Token;
        await queue.WaitAsync(token);
        try
        {
            if (browser == null)
            {
                browser = new WebView2 { Dock = DockStyle.Fill };
                window.Controls.Add(browser);
                _ = window.Handle;
                await browser.EnsureCoreWebView2Async(environment).WaitAsync(token);
                browser.CoreWebView2.NewWindowRequested += (_, e) => e.Handled = true;
                browser.CoreWebView2.DownloadStarting += (_, e) => e.Cancel = true;
            }
            if (home != null) await Navigate(home, 0, token);
            return await Navigate(url, Math.Clamp(maxBytes, 1, 128 * 1024 * 1024), token);
        }
        finally { queue.Release(); }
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
                using var stream = await e.Response.GetContentAsync().WaitAsync(token) ?? throw new IOException("会话响应没有内容");
                using var bytes = new MemoryStream();
                var buffer = new byte[65536];
                for (int count; (count = await stream.ReadAsync(buffer, token)) != 0;)
                {
                    if (bytes.Length + count > maxBytes) throw new IOException("会话响应超过字节上限");
                    bytes.Write(buffer, 0, count);
                }
                var headers = e.Response.Headers;
                result.TrySetResult(new Resource(bytes.ToArray(),
                    headers.Contains("Content-Type") ? headers.GetHeader("Content-Type") : null, e.Response.StatusCode));
            }
            catch (Exception error) { result.TrySetException(error); }
        }
        web.NavigationStarting += Starting;
        web.NavigationCompleted += Completed;
        web.WebResourceResponseReceived += Response;
        try
        {
            web.Navigate(current);
            return await result.Task.WaitAsync(token);
        }
        finally
        {
            web.NavigationStarting -= Starting;
            web.NavigationCompleted -= Completed;
            web.WebResourceResponseReceived -= Response;
            web.Stop();
        }
    }

    private static bool IsWebUrl(Uri uri) =>
        (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps) && uri.UserInfo.Length == 0;

    public void Dispose()
    {
        window.Dispose();
    }
}
