using System.Drawing;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Win32;

internal sealed class ResidentWindow : IDisposable
{
    private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string ApprovalKey = @"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
    private const string LoginItem = AppIdentity.Name;
    private const int SwShow = 5;
    private const int SwRestore = 9;
    private readonly Form window;
    private readonly bool installed;
    private readonly bool fixture;
    private readonly Icon? icon;
    private readonly NotifyIcon? tray;
    private readonly ContextMenuStrip menu = new();
    private bool closeToTray = true;
    private bool quitting;
    private bool fixtureLogin;
    private bool rendererReady;
    private bool showRequested;
    private bool openWallpaperRequested;

    public event Action<bool>? Revealed;

    public ResidentWindow(Form window, string root, bool installed, bool fixture, bool foreground)
    {
        this.window = window;
        this.installed = installed;
        this.fixture = fixture;
        showRequested = foreground;
        if (!fixture)
        {
            using var source = new Bitmap(Path.Combine(root, "electron", "assets", "app-icon.png"));
            using var bitmap = new Bitmap(source, 32, 32);
            var handle = bitmap.GetHicon();
            try { icon = (Icon)Icon.FromHandle(handle).Clone(); }
            finally { DestroyIcon(handle); }
            window.Icon = icon;
            tray = new NotifyIcon { Icon = icon, Text = "壁纸轮播", ContextMenuStrip = menu, Visible = true };
            tray.MouseClick += (_, e) => { if (e.Button == MouseButtons.Left) Show(); };
        }
        window.FormClosing += (_, e) =>
        {
            if (!quitting && e.CloseReason == CloseReason.UserClosing && closeToTray && tray != null)
            {
                e.Cancel = true;
                window.Hide();
            }
        };
    }

    public void UpdateTray(JsonElement message, Action<int> click)
    {
        closeToTray = message.GetProperty("closeToTray").GetBoolean();
        if (tray == null) return;
        var previous = menu.Items.Cast<ToolStripItem>().ToArray();
        menu.Items.Clear();
        foreach (var item in previous) item.Dispose();
        int index = 0;
        foreach (var item in message.GetProperty("items").EnumerateArray())
        {
            int action = index++;
            if (item.TryGetProperty("type", out _))
                menu.Items.Add(new ToolStripSeparator());
            else
            {
                var entry = new ToolStripMenuItem(item.GetProperty("label").GetString())
                {
                    Enabled = !item.TryGetProperty("enabled", out var enabled) || enabled.GetBoolean()
                };
                entry.Click += (_, _) => click(action);
                menu.Items.Add(entry);
            }
        }
    }

    private static string Command => $"\"{Application.ExecutablePath}\" --startup";

    private bool LoginEnabled()
    {
        if (fixture) return fixtureLogin;
        if (!installed) return false;
        using var run = Registry.CurrentUser.OpenSubKey(RunKey);
        if (!string.Equals(run?.GetValue(LoginItem) as string, Command, StringComparison.OrdinalIgnoreCase)) return false;
        using var approval = Registry.CurrentUser.OpenSubKey(ApprovalKey);
        return approval?.GetValue(LoginItem) is not byte[] { Length: > 0 } state || (state[0] & 1) == 0;
    }

    public object StartupSettings() => new { loginAvailable = installed || fixture, openAtLogin = LoginEnabled() };

    public object SetLoginEnabled(bool enabled)
    {
        if (fixture) fixtureLogin = enabled;
        else
        {
            if (!installed) throw new InvalidOperationException("随 Windows 登录启动仅在 Windows 安装版中可用");
            using var run = Registry.CurrentUser.CreateSubKey(RunKey);
            if (enabled)
            {
                using var approval = Registry.CurrentUser.OpenSubKey(ApprovalKey, writable: true);
                approval?.DeleteValue(LoginItem, false);
                run.SetValue(LoginItem, Command);
            }
            else run.DeleteValue(LoginItem, false);
            if (LoginEnabled() != enabled) throw new InvalidOperationException("Windows 未能更新登录启动项");
        }
        return StartupSettings();
    }

    public void Show()
        => Show(false);

    public void Show(bool openWallpaper)
    {
        showRequested = true;
        openWallpaperRequested |= openWallpaper;
        if (!rendererReady) return;
        showRequested = false;
        if (window.WindowState == FormWindowState.Minimized) ShowWindow(window.Handle, SwRestore);
        window.Opacity = 1;
        window.ShowInTaskbar = true;
        window.Show();
        if (!IsWindowVisible(window.Handle)) ShowWindow(window.Handle, SwShow);
        window.Activate();
        Revealed?.Invoke(openWallpaperRequested);
        openWallpaperRequested = false;
    }

    public void NavigationStarted()
    {
        rendererReady = false;
        showRequested |= window.Visible && window.Opacity == 1;
    }

    public void NavigationCompleted()
    {
        rendererReady = true;
        if (showRequested) Show();
    }

    public void Quit()
    {
        quitting = true;
        window.Close();
    }

    public void Dispose()
    {
        tray?.Dispose();
        menu.Dispose();
        icon?.Dispose();
    }

    [DllImport("user32.dll")]
    private static extern bool DestroyIcon(IntPtr handle);
    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr handle);
    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr handle, int command);
}
