using System.Diagnostics;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal static class Program
{
    private const string Origin = "https://walltide-probe.invalid";

    [STAThread]
    private static int Main(string[] args)
    {
        string? sessionPort = args.FirstOrDefault(arg => arg.StartsWith("--session-port=", StringComparison.Ordinal));
        string? sourcePage = args.FirstOrDefault(arg => arg.StartsWith("--source-page=", StringComparison.Ordinal));
        string packagedBackend = Path.Combine(AppContext.BaseDirectory, "app");
        string? backendRoot = Option(args, "--backend-root=") ??
            (File.Exists(Path.Combine(packagedBackend, "electron", "preload.cjs")) ? packagedBackend : null);
        bool backendProbe = args.Contains("--backend-probe");
        bool probe = args.Contains("--probe") || backendProbe || sessionPort != null || sourcePage != null;
        bool background = backendRoot != null && !probe && args.Contains("--startup");
        bool residentMode = backendRoot != null && !probe && !args.Contains("--spectrum-probe") && !args.Contains("--spectrum-live");
        string assets = args.FirstOrDefault(arg => !arg.StartsWith("--", StringComparison.Ordinal))
            ?? Path.Combine(AppContext.BaseDirectory, "web");
        if (!File.Exists(Path.Combine(assets, "index.html")))
        {
            Console.Error.WriteLine("Expected a built WallTide index.html in the supplied web directory.");
            return 2;
        }
        string isolatedData = Path.Combine(Path.GetTempPath(), "walltide-webview2-probe-" + Guid.NewGuid().ToString("N"));
        string data = Option(args, "--data-dir=") ?? (backendRoot != null && !probe
            ? AppIdentity.DataDirectory
            : isolatedData);
        string profile = Path.Combine(data, "webview");
        if (residentMode) AppIdentity.Initialize();
        ApplicationConfiguration.Initialize();
        if (args.Contains("--spectrum-probe") || args.Contains("--spectrum-live"))
            return SpectrumProbe.Run(assets, profile, args.Contains("--spectrum-live"));
        using var activation = residentMode ? new EventWaitHandle(false, EventResetMode.AutoReset, $@"Local\{AppIdentity.Name}.Open") : null;
        using var instance = residentMode ? new Mutex(false, $@"Local\{AppIdentity.Name}.Instance") : null;
        if (instance != null && !IsPrimary(instance))
        {
            if (!background) activation!.Set();
            return 0;
        }
        using var view = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = Color.FromArgb(24, 24, 27) };
        using Form window = backendRoot != null ? new WorkbenchWindow() : new Form { ClientSize = new Size(1200, 760) };
        window.ShowInTaskbar = !probe && backendRoot == null;
        window.Opacity = probe || backendRoot != null ? 0 : 1;
        window.Controls.Add(view);
        int exit = 0;
        var timer = Stopwatch.StartNew();
        var requests = new List<string>();
        var settings = new Dictionary<string, JsonElement>();
        NodeBackend? backend = null;
        ResidentWindow? resident = null;
        RegisteredWaitHandle? instanceWait = null;
        window.Shown += async (_, _) =>
        {
            try
            {
                using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(30));
                string? appRoot = backendRoot != null && sessionPort == null && sourcePage == null
                    ? Path.GetFullPath(backendRoot)
                    : null;
                string workbenchProfile = appRoot == null ? profile : Path.Combine(data, "workbench");
                if (appRoot != null)
                    backend = new NodeBackend(appRoot, data, Option(args, "--fixture-plugins="), backendProbe);
                var environment = await CoreWebView2Environment.CreateAsync(userDataFolder: workbenchProfile).WaitAsync(deadline.Token);
                await view.EnsureCoreWebView2Async(environment).WaitAsync(deadline.Token);
                var web = view.CoreWebView2;
                if (sessionPort != null)
                {
                    await CheckSession(web, sessionPort["--session-port=".Length..], deadline.Token);
                    return;
                }
                if (sourcePage != null)
                {
                    await ReadSourcePage(web, sourcePage["--source-page=".Length..], deadline.Token);
                    return;
                }
                web.SetVirtualHostNameToFolderMapping("walltide-probe.invalid", Path.GetFullPath(assets),
                    CoreWebView2HostResourceAccessKind.Deny);
                web.NavigationStarting += (_, navigation) => navigation.Cancel = !IsAppPage(navigation.Uri);
                if (appRoot != null && backend != null)
                {
                    web.Settings.IsNonClientRegionSupportEnabled = true;
                    web.Settings.IsZoomControlEnabled = false;
                    web.Profile.PreferredColorScheme = CoreWebView2PreferredColorScheme.Dark;
                    resident = new ResidentWindow(window, appRoot,
                        string.Equals(appRoot, packagedBackend, StringComparison.OrdinalIgnoreCase),
                        backendProbe, !background && !probe);
                    backend.Connect(view, window, assets, profile, resident, IsAppPage);
                    string bridge = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "backend-bridge.js"));
                    string preload = File.ReadAllText(Path.Combine(appRoot, "electron", "preload.cjs"));
                    await web.AddScriptToExecuteOnDocumentCreatedAsync(
                        "(() => { if (location.origin !== " + JsonSerializer.Serialize(Origin) + " || window.top !== window) return;\n" +
                        "(() => {\n" + bridge + "\n})();\n" + preload + "\ndelete window.walltideWebViewTransport;\n})();").WaitAsync(deadline.Token);
                    web.Navigate(Origin + (backendProbe ? "/index.html?e2e=1" : background ? "/index.html?background=1" : "/index.html"));
                    if (background) window.Hide();
                    if (activation != null)
                        instanceWait = ThreadPool.RegisterWaitForSingleObject(activation, (_, _) =>
                        {
                            try { window.BeginInvoke(resident.Show); }
                            catch (InvalidOperationException) { }
                        }, null, Timeout.Infinite, false);
                    if (backendProbe) await VerifyBackend(web, deadline.Token);
                    return;
                }
                web.NewWindowRequested += (_, request) => request.Handled = true;
                web.WebMessageReceived += (_, message) =>
                {
                    if (!IsAppPage(message.Source)) return;
                    using var json = JsonDocument.Parse(message.WebMessageAsJson);
                    var payload = json.RootElement;
                    if (!payload.TryGetProperty("id", out var id) || !id.TryGetInt32(out int callId)
                        || !payload.TryGetProperty("method", out var method) || method.ValueKind != JsonValueKind.String
                        || !payload.TryGetProperty("args", out var arguments) || arguments.ValueKind != JsonValueKind.Array) return;
                    string name = method.GetString()!;
                    requests.Add(name);
                    if (name == "windowClose")
                    {
                        window.Close();
                        return;
                    }
                    try
                    {
                        object? result = name switch
                        {
                            "getSetting" => settings.TryGetValue(arguments[0].GetString()!, out var setting) ? setting : arguments[1],
                            "setSetting" => SaveSetting(settings, arguments),
                            "sourcesList" => new[] { new { id = "probe", name = "Prototype fixture", caps = new { }, defaultProxy = false, loadError = (string?)null } },
                            "favoriteIds" or "interactions" or "downloads" or "search" => Array.Empty<object>(),
                            "sourceOptions" or "gateState" => new { },
                            "proxyUrl" or "downloadDir" => "",
                            "startupSettings" => new { windows = true, loginAvailable = false, openAtLogin = false, trayResident = false },
                            "windowMin" => window.WindowState = FormWindowState.Minimized,
                            "windowMax" => window.WindowState = window.WindowState == FormWindowState.Maximized
                                ? FormWindowState.Normal : FormWindowState.Maximized,
                            _ => throw new NotSupportedException("Prototype method unavailable: " + name)
                        };
                        web.PostWebMessageAsJson(JsonSerializer.Serialize(new { id = callId, result }));
                    }
                    catch (Exception error)
                    {
                        web.PostWebMessageAsJson(JsonSerializer.Serialize(new { id = callId, error = error.Message }));
                    }
                };
                await web.AddScriptToExecuteOnDocumentCreatedAsync(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "bridge.js")))
                    .WaitAsync(deadline.Token);
                web.Navigate(Origin + "/index.html?e2e=1&background=1");
                if (!probe) return;
                await WaitFor(() => web.ExecuteScriptAsync("!!document.querySelector('main input')"), deadline.Token);
                await WaitFor(() => Task.FromResult(requests.Contains("sourcesList") ? "true" : "false"), deadline.Token);
                long startupMs = timer.ElapsedMilliseconds;

                await web.ExecuteScriptAsync("""
                    (() => {
                      const input = document.querySelector('main input');
                      input.focus();
                      return document.activeElement === input;
                    })()
                    """).WaitAsync(deadline.Token);
                await web.CallDevToolsProtocolMethodAsync("Input.insertText", """{"text":"山水 landscape"}""")
                    .WaitAsync(deadline.Token);
                if (JsonSerializer.Deserialize<string>(await web.ExecuteScriptAsync("document.querySelector('main input').value").WaitAsync(deadline.Token))
                    != "山水 landscape")
                    throw new InvalidOperationException("Search input did not retain mixed-language text.");
                await web.ExecuteScriptAsync("document.querySelector('main input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))")
                    .WaitAsync(deadline.Token);
                await WaitFor(() => Task.FromResult(requests.Contains("search") ? "true" : "false"), deadline.Token);
                double ratio = JsonSerializer.Deserialize<double>(await web.ExecuteScriptAsync("devicePixelRatio").WaitAsync(deadline.Token));
                view.ZoomFactor = 1.25;
                await WaitFor(() => web.ExecuteScriptAsync(FormattableString.Invariant($"devicePixelRatio > {ratio * 1.1}")), deadline.Token);
                string errors = await web.ExecuteScriptAsync("window.__errs").WaitAsync(deadline.Token);
                if (errors != "[]") throw new InvalidOperationException("Vue errors: " + errors);
                Console.WriteLine(JsonSerializer.Serialize(new
                {
                    startupMs, runtime = environment.BrowserVersionString, originalDpr = ratio,
                    zoomedDpr = JsonSerializer.Deserialize<double>(await web.ExecuteScriptAsync("devicePixelRatio").WaitAsync(deadline.Token)),
                    searchBridge = true, browserProfile = "isolated", vueErrors = 0
                }));
            }
            catch (Exception error)
            {
                Console.Error.WriteLine(error);
                exit = 1;
                if (resident != null) resident.Quit();
                else window.Close();
            }
            finally { if (probe) window.Close(); }
        };
        Application.Run(window);
        instanceWait?.Unregister(null);
        backend?.Dispose();
        resident?.Dispose();
        instance?.ReleaseMutex();
        return exit;
    }

    private static bool IsPrimary(Mutex instance)
    {
        try { return instance.WaitOne(0); }
        catch (AbandonedMutexException) { return true; }
    }

    private static string? Option(string[] arguments, string prefix) =>
        arguments.FirstOrDefault(arg => arg.StartsWith(prefix, StringComparison.Ordinal))?[prefix.Length..];

    private static async Task VerifyBackend(CoreWebView2 web, CancellationToken token)
    {
        await WaitFor(() => web.ExecuteScriptAsync("!!window.__stores && !!document.querySelector('main input')"), token);
        await web.ExecuteScriptAsync("""
            (() => {
              const log = console.log.bind(console)
              window.feedWorkerProof = false
              console.log = (...args) => {
                if (args.some(value => typeof value === 'string' && value.startsWith('[rec] score ok'))) window.feedWorkerProof = true
                log(...args)
              }
            })()
            """).WaitAsync(token);
        double initialDpr = JsonSerializer.Deserialize<double>(await web.ExecuteScriptAsync("devicePixelRatio").WaitAsync(token));
        await VerifyZoom(web, "=", initialDpr * 1.1, token);
        await VerifyZoom(web, "-", initialDpr, token);
        await VerifyZoom(web, "+", initialDpr * 1.1, token);
        await VerifyZoom(web, "0", initialDpr, token);
        await web.ExecuteScriptAsync("""
            (async () => {
              try {
                const store = await window.__stores.useAppStore()
                await store.loadFeed()
                for (let attempt = 0; store.feedLoading && attempt < 80; attempt++)
                  await new Promise(resolve => setTimeout(resolve, 50))
                if (!store.feedPosts.some(item => item.source === 'walltide-fixture')) throw Error('Recommendation did not receive the fixture')
                if (!window.feedWorkerProof) throw Error('Recommendation did not use the worker')
                await store.runSearch('walltidefixture')
                const post = store.merged.find(entry => entry.source === 'walltide-fixture')
                if (!post) throw Error(store.searchError || store.results[0]?.error || 'Vue search did not return the fixture result')
                store.openLightbox(post)
                let previewLoaded = false
                for (let attempt = 0; attempt < 80; attempt++) {
                  const img = document.querySelector('[data-lightbox] img')
                  if (img?.complete && img.naturalWidth === 1) { previewLoaded = true; break }
                  await new Promise(resolve => setTimeout(resolve, 50))
                }
                if (!previewLoaded) throw Error('Image preview did not decode in the workbench')
                store.closeLightbox()
                const detail = await window.api.detail(post.source, post.source_id)
                if (detail.title !== post.title) throw Error('Detail did not round trip')
                const author = await window.api.authorWorks(post.source, 'fixture-author', 1)
                if (!author.ok || !author.posts.some(item => item.source_id === post.source_id)) throw Error('Author results did not round trip')
                const following = await window.api.follow({ source: post.source, uploader: 'fixture-author', display: 'Fixture author' })
                if (!following.ok || !(await window.api.follows(post.source)).some(item => item.uploader === 'fixture-author'))
                  throw Error('Following an author did not persist')
                const added = await window.api.createFolder('WebView2 proof')
                if (!added.ok) throw Error('Creating a folder failed')
                await window.api.favorite(post, 'WebView2 proof')
                const ids = await window.api.favoriteIds()
                if (!ids.includes('walltide-fixture:one')) throw Error('Favorite did not persist')
                await window.api.setSetting('webview2Proof', 'persisted')
                if ((await window.api.getSetting('webview2Proof', null)) !== 'persisted') throw Error('Settings did not persist')
                const fetched = await window.api.downloadFetchBytes(post.full_url, post.source)
                if (!fetched.ok || new Uint8Array(fetched.bytes)[0] !== 0x89) throw Error('Binary reply did not round trip: ' + fetched.error)
                const saved = await window.api.downloadSave(post, fetched.bytes, '.png')
                if (!saved.ok) throw Error('Binary download could not save: ' + saved.error)
                const nextProxy = await window.api.getSetting('webview2ProofNextProxy', null)
                if (nextProxy) {
                  const changed = await window.api.setProxyUrl(nextProxy)
                  if (!changed.ok || await window.api.proxyUrl() !== nextProxy)
                    throw Error('The proxy preference did not update')
                }
                const queued = await window.api.download({
                  ...post, source_id: 'retry', full_url: new URL('/retry.png', post.full_url).href
                })
                async function waitForDownload(status) {
                  let task
                  for (let attempt = 0; attempt < 240; attempt++) {
                    const tasks = await window.api.downloads()
                    task = tasks.find(item => item.id === queued.id)
                    if (task?.status === status) return task
                    await new Promise(resolve => setTimeout(resolve, 50))
                  }
                  throw Error('Download did not reach ' + status + ': ' + task?.status + ' ' + task?.error)
                }
                if (!(await waitForDownload('failed')).error) throw Error('Download failure had no error')
                await window.api.downloadRetry(queued.id)
                await waitForDownload('done')
                if (fetched.via === 'session') {
                  const oversize = await window.api.downloadFetchBytes(new URL('/oversize.png', post.full_url).href, post.source)
                  if (oversize.ok || !oversize.error?.includes('字节上限')) throw Error('Oversized attachment was not rejected: ' + oversize.error)
                }
                if (nextProxy) {
                  await window.api.setProxyUrl('http://127.0.0.1:0')
                  const invalid = await window.api.downloadFetchBytes(post.full_url, post.source)
                  if (invalid.ok || !invalid.error?.includes('代理地址无效')) throw Error('Invalid proxy did not fail explicitly')
                  await window.api.setProxyUrl(nextProxy)
                  const recovered = await window.api.downloadFetchBytes(post.full_url, post.source)
                  if (!recovered.ok) throw Error('Valid proxy did not recover: ' + recovered.error)
                }
                const applied = await window.api.wallpaperApplyNow({
                  mode: 'single', folder: 'WebView2 proof', imageId: 'walltide-fixture:one', fillMode: 'fill'
                })
                if (!applied.ok) throw Error('Applying a static wallpaper: ' + applied.error)
                const record = await window.api.wallpaperRecordPreview('single')
                const originalBytes = new Uint8Array(fetched.bytes)
                if (!(record instanceof ArrayBuffer) || record.byteLength !== originalBytes.byteLength ||
                    !new Uint8Array(record).every((byte, index) => byte === originalBytes[index]))
                  throw Error('Saved wallpaper preview did not receive image bytes')
                const enabled = await window.api.setStartupSetting('openAtLogin', true)
                if (!enabled.loginAvailable || !enabled.openAtLogin) throw Error('Enable login setting failed')
                const disabled = await window.api.setStartupSetting('openAtLogin', false)
                if (disabled.openAtLogin) throw Error('Disable login setting failed')
                const tray = await window.api.setStartupSetting('trayResident', false)
                if (tray.trayResident) throw Error('Close to tray preference failed')
                window.backendProof = { search: true, favorite: true, settings: true, binaryDownload: true,
                  staticWallpaper: true, loginSetting: true, traySetting: true, author: true, following: true,
                  downloadRetry: true, keyboardZoom: true, recommendationWorker: true, preview: true, recordPreview: true }
              } catch (error) { window.backendProof = { error: error.message } }
            })()
            """).WaitAsync(token);
        await WaitFor(() => web.ExecuteScriptAsync("!!window.backendProof"), token);
        string result = await web.ExecuteScriptAsync("window.backendProof").WaitAsync(token);
        using var json = JsonDocument.Parse(result);
        if (json.RootElement.TryGetProperty("error", out var error)) throw new InvalidOperationException(error.GetString());
        Console.WriteLine(result);
    }

    private static async Task VerifyZoom(CoreWebView2 web, string key, double expected, CancellationToken token)
    {
        // The probe leaves its window in the background, so it cannot depend on keyboard focus.
        string options = JsonSerializer.Serialize(new { key, ctrlKey = true, bubbles = true, cancelable = true });
        await web.ExecuteScriptAsync($"document.body.dispatchEvent(new KeyboardEvent('keydown', {options}))").WaitAsync(token);
        await WaitFor(() => web.ExecuteScriptAsync(
            FormattableString.Invariant($"Math.abs(devicePixelRatio - {expected}) < 0.01")), token);
    }

    private static bool IsAppPage(string? source) =>
        Uri.TryCreate(source, UriKind.Absolute, out var uri) &&
        uri.GetLeftPart(UriPartial.Authority) == Origin;

    private static object? SaveSetting(Dictionary<string, JsonElement> settings, JsonElement args)
    {
        settings[args[0].GetString()!] = args[1].Clone();
        return null;
    }

    private static async Task WaitFor(Func<Task<string>> read, CancellationToken token)
    {
        while (await read().WaitAsync(token) != "true") await Task.Delay(50, token);
    }

    private static async Task CheckSession(CoreWebView2 web, string value, CancellationToken token)
    {
        if (!ushort.TryParse(value, out ushort port) || port == 0)
            throw new ArgumentException("A loopback port is required.");
        string origin = $"http://127.0.0.1:{port}";
        var loaded = new TaskCompletionSource<bool>();
        web.NavigationStarting += (_, navigation) => navigation.Cancel = navigation.Uri != origin + "/session";
        web.NavigationCompleted += (_, navigation) => loaded.TrySetResult(navigation.IsSuccess);
        web.Navigate(origin + "/session");
        if (!await loaded.Task.WaitAsync(token)) throw new InvalidOperationException("Fixture navigation failed.");
        await WaitFor(() => web.ExecuteScriptAsync("window.sessionProof === true"), token);
        if (!(await web.CookieManager.GetCookiesAsync(origin).WaitAsync(token)).Any(cookie => cookie.Name == "walltide_probe"))
            throw new InvalidOperationException("Session cookie missing in the browser profile.");
        Console.WriteLine("Browser session passed: navigation, cookie, image preview and original bytes.");
    }

    private static bool IsSourcePage(string? value) =>
        Uri.TryCreate(value, UriKind.Absolute, out var uri) &&
        uri.GetLeftPart(UriPartial.Authority) == "https://4kwallpapers.com" &&
        uri.AbsolutePath.StartsWith("/anime/", StringComparison.Ordinal);

    private static async Task ReadSourcePage(CoreWebView2 web, string page, CancellationToken token)
    {
        if (!IsSourcePage(page)) throw new ArgumentException("The source probe accepts public 4KWallpapers anime pages.");
        var response = new TaskCompletionSource<string>();
        web.NavigationStarting += (_, navigation) => navigation.Cancel = !IsSourcePage(navigation.Uri);
        web.NewWindowRequested += (_, request) => request.Handled = true;
        web.NavigationCompleted += (_, navigation) =>
        {
            if (!navigation.IsSuccess)
                response.TrySetException(new InvalidOperationException("Source navigation: " + navigation.WebErrorStatus));
        };
        web.WebResourceResponseReceived += async (_, resource) =>
        {
            if (resource.Request.Uri != page) return;
            try
            {
                if (resource.Response.StatusCode != 200)
                    throw new InvalidOperationException("Source HTTP status: " + resource.Response.StatusCode);
                using var content = await resource.Response.GetContentAsync().WaitAsync(token);
                using var reader = new StreamReader(content);
                response.TrySetResult(await reader.ReadToEndAsync(token));
            }
            catch (Exception error) { response.TrySetException(error); }
        };
        web.Navigate(page);
        Console.WriteLine(JsonSerializer.Serialize(await response.Task.WaitAsync(token)));
    }
}
