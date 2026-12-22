using System.Drawing.Imaging;
using System.Numerics;
using System.Runtime.InteropServices;
using Vortice.Direct3D;
using Vortice.Direct3D11;
using Vortice.DirectComposition;
using Vortice.DXGI;

namespace WallpaperMotion;

// Desktop window placement and composition swap-chain approach adapted from
// Offblink/Dyn v1.0.0 (MIT). See LICENSE-Dyn.txt.
internal sealed class DesktopSurface : IDisposable
{
    private readonly Form window;
    private readonly nint desktop;
    private readonly ID3D11Device device;
    private readonly ID3D11DeviceContext context;
    private readonly IDXGISwapChain1 swap;
    private readonly IDCompositionDevice composition;
    private readonly IDCompositionTarget target;
    private readonly IDCompositionVisual visual;
    private IDCompositionVisual? spectrumVisual;
    private IDXGISwapChain1? spectrumSwap;
    private Size spectrumSize;

    public Rectangle ScreenBounds { get; }
    public Size Size { get; }

    public DesktopSurface(Rectangle screen)
    {
        ScreenBounds = screen;
        double scale = Math.Min(1, Math.Min(1920.0 / screen.Width, 1080.0 / screen.Height));
        Size = new Size((int)Math.Round(screen.Width * scale), (int)Math.Round(screen.Height * scale));
        window = new Form { FormBorderStyle = FormBorderStyle.None, ShowInTaskbar = false };
        try
        {
            desktop = Attach(window.Handle, screen);
            D3D11.D3D11CreateDevice(null, DriverType.Hardware, DeviceCreationFlags.BgraSupport,
                new[] { FeatureLevel.Level_11_1, FeatureLevel.Level_11_0 }, out device, out context).CheckError();
            using var dxgi = device.QueryInterface<IDXGIDevice>();
            using var adapter = dxgi.GetAdapter();
            using var factory = adapter.GetParent<IDXGIFactory2>();
            swap = factory.CreateSwapChainForComposition(device, new SwapChainDescription1
            {
                Width = (uint)Size.Width,
                Height = (uint)Size.Height,
                Format = Format.B8G8R8A8_UNorm,
                BufferCount = 2,
                BufferUsage = Usage.RenderTargetOutput,
                SampleDescription = new(1, 0),
                SwapEffect = SwapEffect.FlipSequential,
                AlphaMode = AlphaMode.Premultiplied,
            });
            composition = DComp.DCompositionCreateDevice<IDCompositionDevice>(dxgi);
            composition.CreateTargetForHwnd(window.Handle, true, out target).CheckError();
            visual = composition.CreateVisual();
            visual.SetContent(swap).CheckError();
            visual.SetTransform(Matrix3x2.CreateScale((float)screen.Width / Size.Width, (float)screen.Height / Size.Height)).CheckError();
            target.SetRoot(visual).CheckError();
            composition.Commit().CheckError();
        }
        catch
        {
            Dispose();
            throw;
        }
    }

    public void Present(Bitmap frame)
    {
        VerifyWindow();

        using var buffer = swap.GetBuffer<ID3D11Texture2D>(0);
        var pixels = frame.LockBits(new Rectangle(Point.Empty, Size), ImageLockMode.ReadOnly, PixelFormat.Format32bppPArgb);
        try { context.UpdateSubresource(buffer, 0, null, pixels.Scan0, (uint)pixels.Stride, 0); }
        finally { frame.UnlockBits(pixels); }
        swap.Present(1, PresentFlags.None).CheckError();
        if (!IsWindowVisible(window.Handle)) ShowWindow(window.Handle, 4);
    }

    public void PresentSpectrum(int sourcePid, long handle, int width, int height)
    {
        VerifyWindow();
        using var source = OpenSpectrum(device, sourcePid, handle, width, height);
        var size = new Size(width, height);
        if (spectrumSwap == null || spectrumSize != size)
        {
            ClearSpectrum();
            using var dxgi = device.QueryInterface<IDXGIDevice>();
            using var adapter = dxgi.GetAdapter();
            using var factory = adapter.GetParent<IDXGIFactory2>();
            spectrumSwap = factory.CreateSwapChainForComposition(device, new SwapChainDescription1
            {
                Width = (uint)width, Height = (uint)height,
                Format = Format.B8G8R8A8_UNorm, BufferCount = 2,
                BufferUsage = Usage.RenderTargetOutput, SampleDescription = new(1, 0),
                SwapEffect = SwapEffect.FlipSequential, AlphaMode = AlphaMode.Premultiplied
            });
            spectrumSize = size;
            spectrumVisual = composition.CreateVisual();
            spectrumVisual.SetContent(spectrumSwap).CheckError();
            spectrumVisual.SetTransform(Matrix3x2.CreateScale((float)Size.Width / width, (float)Size.Height / height)).CheckError();
            visual.AddVisual(spectrumVisual, true, null).CheckError();
            composition.Commit().CheckError();
        }
        using var buffer = spectrumSwap.GetBuffer<ID3D11Texture2D>(0);
        CopySpectrum(context, buffer, source);
        spectrumSwap.Present(1, PresentFlags.None).CheckError();
        if (!IsWindowVisible(window.Handle)) ShowWindow(window.Handle, 4);
    }

    public void ClearSpectrum()
    {
        if (spectrumVisual != null)
        {
            visual.RemoveVisual(spectrumVisual).CheckError();
            spectrumVisual.Dispose();
            spectrumVisual = null;
            composition.Commit().CheckError();
        }
        spectrumSwap?.Dispose();
        spectrumSwap = null;
    }

    public static void ProbeSpectrum(int sourcePid, long handle, int width, int height)
    {
        using var probe = new SpectrumProbe();
        probe.Copy(sourcePid, handle, width, height);
    }

    // The sustained diagnostic reuses GPU resources like the live composer.
    // It has no window, swap chain, or connection to the Windows desktop.
    internal sealed class SpectrumProbe : IDisposable
    {
        private readonly ID3D11Device device;
        private readonly ID3D11DeviceContext context;
        private ID3D11Texture2D? target;
        private Size size;

        public SpectrumProbe()
        {
            D3D11.D3D11CreateDevice(null, DriverType.Hardware, DeviceCreationFlags.BgraSupport,
                new[] { FeatureLevel.Level_11_1, FeatureLevel.Level_11_0 }, out device, out context).CheckError();
        }

        public void Copy(int sourcePid, long handle, int width, int height)
        {
            using var source = OpenSpectrum(device, sourcePid, handle, width, height);
            var requested = new Size(width, height);
            if (target == null || requested != size)
            {
                var next = device.CreateTexture2D(new Texture2DDescription
                {
                    Width = (uint)width, Height = (uint)height, MipLevels = 1, ArraySize = 1,
                    Format = Format.B8G8R8A8_UNorm, SampleDescription = new(1, 0)
                });
                target?.Dispose();
                target = next;
                size = requested;
            }
            CopySpectrum(context, target, source);
            device.DeviceRemovedReason.CheckError();
        }

        public void Dispose()
        {
            target?.Dispose();
            context.Dispose();
            device.Dispose();
        }
    }

    private static ID3D11Texture2D OpenSpectrum(ID3D11Device device, int sourcePid, long handle, int width, int height)
    {
        if (sourcePid <= 0 || handle <= 0 || width is < 1 or > 4096 || height is < 1 or > 2160)
            throw new ArgumentException("声音效果的共享纹理参数无效");
        nint sourceProcess = OpenProcess(0x0040, false, sourcePid); // PROCESS_DUP_HANDLE
        if (sourceProcess == 0) throw new InvalidOperationException("无法访问声音效果渲染进程");
        try
        {
            if (!DuplicateHandle(sourceProcess, (nint)handle, GetCurrentProcess(), out var localHandle, 0, false, 2))
                throw new InvalidOperationException("无法复制声音效果纹理句柄");
            try
            {
                using var device1 = device.QueryInterface<ID3D11Device1>();
                var texture = device1.OpenSharedResource1<ID3D11Texture2D>(localHandle);
                var desc = texture.Description;
                if (desc.Width == width && desc.Height == height && desc.ArraySize == 1 &&
                    desc.MipLevels == 1 && desc.SampleDescription.Count == 1 &&
                    desc.Format is Format.B8G8R8A8_UNorm or Format.B8G8R8A8_UNorm_SRgb or Format.B8G8R8A8_Typeless)
                    return texture;
                texture.Dispose();
                throw new InvalidOperationException($"声音效果的共享纹理格式不匹配：{desc.Format}");
            }
            finally { CloseHandle(localHandle); }
        }
        finally { CloseHandle(sourceProcess); }
    }

    private static unsafe void CopySpectrum(ID3D11DeviceContext context, ID3D11Texture2D target, ID3D11Texture2D source)
    {
        using var mutex = source.QueryInterfaceOrNull<IDXGIKeyedMutex>();
        if (mutex != null)
        {
            // WAIT_TIMEOUT is positive, so the generated HRESULT wrapper alone cannot detect it.
            var acquire = (delegate* unmanaged[Stdcall]<nint, ulong, uint, int>)(*(nint**)mutex.NativePointer)[3];
            if (acquire(mutex.NativePointer, 0, 16) != 0)
                throw new InvalidOperationException("声音效果的共享纹理未就绪");
        }
        try
        {
            context.CopyResource(target, source);
            context.Flush();
        }
        finally { mutex?.ReleaseSync(0); }
    }

    private void VerifyWindow()
    {
        if (!IsWindow(window.Handle) || GetParent(window.Handle) != desktop)
            throw new InvalidOperationException("Windows 桌面绘制窗口已失效");
    }

    internal static nint Attach(nint window, Rectangle bounds)
    {
        var root = FindWindow("Progman", null);
        if (root == 0) throw new InvalidOperationException("找不到 Windows 桌面");
        var worker = FindWindowEx(root, 0, "WorkerW", null);
        if (worker == 0)
        {
            SendMessageTimeout(root, 0x052c, 0xD, 1, 2, 1000, out _);
            if (FindWindowEx(root, 0, "WorkerW", null) == 0)
                SendMessageTimeout(root, 0x052c, 0, 0, 2, 1000, out _);
        }
        var icons = FindWindowEx(root, 0, "SHELLDLL_DefView", null);
        worker = FindWindowEx(root, 0, "WorkerW", null);
        if (icons == 0 || worker == 0)
            throw new InvalidOperationException("找不到支持动效的桌面图标层和壁纸层");

        SetWindowLong(window, -16, (GetWindowLong(window, -16) & ~unchecked((int)0x80000000)) | 0x40000000);
        // The transparent spectrum surface must not inherit an opaque GDI backing bitmap.
        SetWindowLong(window, -20, (GetWindowLong(window, -20) & ~0x40000) | 0x082000A0);
        SetParent(window, root);
        PlaceBelowIcons(window, root, icons, bounds);
        return root;
    }

    internal static void RaiseBelowIcons(nint window, Rectangle bounds)
    {
        var root = GetParent(window);
        var icons = FindWindowEx(root, 0, "SHELLDLL_DefView", null);
        if (root == 0 || icons == 0) throw new InvalidOperationException("找不到 Windows 桌面图标层");
        PlaceBelowIcons(window, root, icons, bounds);
    }

    private static void PlaceBelowIcons(nint window, nint root, nint icons, Rectangle bounds)
    {
        var location = bounds.Location;
        if (GetParent(window) != root || !ScreenToClient(root, ref location) ||
            !SetWindowPos(window, icons, location.X, location.Y, bounds.Width, bounds.Height, 0x10))
            throw new InvalidOperationException("无法把动效放在主屏桌面图标下");
    }

    public void Dispose()
    {
        window.Dispose();
        spectrumVisual?.Dispose();
        spectrumSwap?.Dispose();
        visual?.Dispose();
        target?.Dispose();
        composition?.Dispose();
        swap?.Dispose();
        context?.Dispose();
        device?.Dispose();
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern nint FindWindow(string className, string? title);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern nint FindWindowEx(nint parent, nint after, string className, string? title);
    [DllImport("user32.dll")] private static extern nint SendMessageTimeout(nint h, uint message, nint w, nint l, uint flags, uint timeout, out nint result);
    [DllImport("user32.dll")] private static extern int GetWindowLong(nint hwnd, int index);
    [DllImport("user32.dll")] private static extern int SetWindowLong(nint hwnd, int index, int value);
    [DllImport("user32.dll")] private static extern nint GetParent(nint hwnd);
    [DllImport("user32.dll")] private static extern nint SetParent(nint child, nint parent);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(nint hwnd, nint after, int x, int y, int width, int height, uint flags);
    [DllImport("user32.dll")] private static extern bool ScreenToClient(nint hwnd, ref Point point);
    [DllImport("user32.dll")] private static extern bool ShowWindow(nint hwnd, int command);
    [DllImport("user32.dll")] private static extern bool IsWindow(nint hwnd);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(nint hwnd);
    [DllImport("kernel32.dll")] private static extern nint OpenProcess(uint access, bool inherit, int processId);
    [DllImport("kernel32.dll")] private static extern nint GetCurrentProcess();
    [DllImport("kernel32.dll")] private static extern bool DuplicateHandle(nint source, nint handle, nint target, out nint result, uint access, bool inherit, uint options);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(nint handle);
}
