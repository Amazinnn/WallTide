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
            ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "WallTideWebView2Preview")
            : isolatedData);
        string profile = Path.Combine(data, "webview");
        ApplicationConfiguration.Initialize();
        if (args.Contains("--spectrum-probe") || args.Contains("--spectrum-live"))
            return SpectrumProbe.Run(assets, profile, args.Contains("--spectrum-live"));
        using var activation = residentMode ? new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\WallTideWebView2Preview.Open") : null;
        using var instance = residentMode ? new Mutex(false, @"Local\WallTideWebView2Preview.Instance") : null;
        if (instance != null && !IsPrimary(instance))
        {
            if (!background) activation!.Set();
            return 0;
        }
        using var view = new WebView2 { Dock = DockStyle.Fill };
        using Form window = backendRoot != null ? new WorkbenchWindow() : new Form { ClientSize = new Size(1200, 760) };
        window.ShowInTaskbar = !probe && !background;
        window.Opacity = probe || background ? 0 : 1;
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
                var environment = await CoreWebView2Environment.CreateAsync(userDataFolder: profile).WaitAsync(deadline.Token);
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
                web.NewWindowRequested += (_, request) => request.Handled = true;
                if (backendRoot != null)
                {
                    web.Settings.IsNonClientRegionSupportEnabled = true;
                    resident = new ResidentWindow(window, Path.GetFullPath(backendRoot),
                        string.Equals(Path.GetFullPath(backendRoot), packagedBackend, StringComparison.OrdinalIgnoreCase), backendProbe);
                    backend = new NodeBackend(Path.GetFullPath(backendRoot), data,
                        Option(args, "--fixture-plugins="), window, backendProbe);
                    backend.Connect(web, window, assets, resident, IsAppPage);
                    string bridge = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "backend-bridge.js"));
                    string preload = File.ReadAllText(Path.Combine(backendRoot, "electron", "preload.cjs"));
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
            (async () => {
              try {
                const store = await window.__stores.useAppStore()
                await store.runSearch('walltidefixture')
                const post = store.merged.find(entry => entry.source === 'walltide-fixture')
                if (!post) throw Error(store.searchError || store.results[0]?.error || 'Vue search did not return the fixture result')
                const detail = await window.api.detail(post.source, post.source_id)
                if (detail.title !== post.title) throw Error('Detail did not round trip')
                const added = await window.api.createFolder('WebView2 proof')
                if (!added.ok) throw Error('Creating a folder failed')
                await window.api.favorite(post, 'WebView2 proof')
                const ids = await window.api.favoriteIds()
                if (!ids.includes('walltide-fixture:one')) throw Error('Favorite did not persist')
                await window.api.setSetting('webview2Proof', 'persisted')
                if ((await window.api.getSetting('webview2Proof', null)) !== 'persisted') throw Error('Settings did not persist')
                const fetched = await window.api.downloadFetchBytes(post.full_url, post.source)
                if (!fetched.ok || new Uint8Array(fetched.bytes)[0] !== 0x89) throw Error('Binary reply did not round trip')
                const saved = await window.api.downloadSave(post, fetched.bytes, '.png')
                if (!saved.ok) throw Error('Binary download could not save: ' + saved.error)
                const applied = await window.api.wallpaperApplyNow({
                  mode: 'single', folder: 'WebView2 proof', imageId: 'walltide-fixture:one', fillMode: 'fill'
                })
                if (!applied.ok) throw Error('Applying a static wallpaper: ' + applied.error)
                const enabled = await window.api.setStartupSetting('openAtLogin', true)
                if (!enabled.loginAvailable || !enabled.openAtLogin) throw Error('Enable login setting failed')
                const disabled = await window.api.setStartupSetting('openAtLogin', false)
                if (disabled.openAtLogin) throw Error('Disable login setting failed')
                const tray = await window.api.setStartupSetting('trayResident', false)
                if (tray.trayResident) throw Error('Close to tray preference failed')
                window.backendProof = { search: true, favorite: true, settings: true, binaryDownload: true,
                  staticWallpaper: true, loginSetting: true, traySetting: true }
              } catch (error) { window.backendProof = { error: error.message } }
            })()
            """).WaitAsync(token);
        await WaitFor(() => web.ExecuteScriptAsync("!!window.backendProof"), token);
        string result = await web.ExecuteScriptAsync("window.backendProof").WaitAsync(token);
        using var json = JsonDocument.Parse(result);
        if (json.RootElement.TryGetProperty("error", out var error)) throw new InvalidOperationException(error.GetString());
        Console.WriteLine(result);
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
