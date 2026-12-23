using System.Runtime.InteropServices;

internal static class AppIdentity
{
#if LEGACY_UPGRADE
    public const string Name = "com.wallpaperapp.app";
    public const string WindowTitle = "Wallpaper App";
    public static string DataDirectory => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "wallpaper-app");

    public static void Initialize() => Marshal.ThrowExceptionForHR(SetCurrentProcessExplicitAppUserModelID(Name));

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int SetCurrentProcessExplicitAppUserModelID(string appId);
#else
    public const string Name = "WallTideWebView2Preview";
    public const string WindowTitle = "WallTide";
    public static string DataDirectory => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), Name);

    public static void Initialize() { }
#endif
}
