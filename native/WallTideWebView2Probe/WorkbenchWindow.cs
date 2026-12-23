internal sealed class WorkbenchWindow : Form
{
    private const int WmNcCalcSize = 0x83;
    private const int WmNcHitTest = 0x84;
    private const int HtClient = 1;
    private const int HtLeft = 10;
    private const int HtRight = 11;
    private const int HtTop = 12;
    private const int HtTopLeft = 13;
    private const int HtTopRight = 14;
    private const int HtBottom = 15;
    private const int HtBottomLeft = 16;
    private const int HtBottomRight = 17;

    public WorkbenchWindow()
    {
        Text = AppIdentity.WindowTitle;
        BackColor = Color.FromArgb(24, 24, 27);
        StartPosition = FormStartPosition.CenterScreen;
        ClientSize = DpiSize(1440, 900);
        MinimumSize = DpiSize(760, 360);
        RefreshFrame();
    }

    private Size DpiSize(int width, int height) => new(width * DeviceDpi / 96, height * DeviceDpi / 96);
    private int ResizeBorder => Math.Max(4, 4 * DeviceDpi / 96);

    private void RefreshFrame()
    {
        Padding = WindowState == FormWindowState.Maximized ? Padding.Empty : new Padding(ResizeBorder);
        if (WindowState == FormWindowState.Normal)
            MaximizedBounds = Screen.FromControl(this).WorkingArea;
    }

    protected override void OnResize(EventArgs e)
    {
        base.OnResize(e);
        if (IsHandleCreated) RefreshFrame();
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WmNcCalcSize && m.WParam != IntPtr.Zero)
        {
            m.Result = IntPtr.Zero;
            return;
        }
        base.WndProc(ref m);
        if (m.Msg != WmNcHitTest || WindowState != FormWindowState.Normal || (int)m.Result != HtClient) return;
        long coords = m.LParam.ToInt64();
        var point = PointToClient(new Point(unchecked((short)coords), unchecked((short)(coords >> 16))));
        bool left = point.X < ResizeBorder;
        bool right = point.X >= ClientSize.Width - ResizeBorder;
        int hit = point.Y < ResizeBorder ? (left ? HtTopLeft : right ? HtTopRight : HtTop)
            : point.Y >= ClientSize.Height - ResizeBorder ? (left ? HtBottomLeft : right ? HtBottomRight : HtBottom)
            : left ? HtLeft : right ? HtRight : HtClient;
        m.Result = (IntPtr)hit;
    }
}
