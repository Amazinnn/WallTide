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
        MinimumSize = DpiSize(760, 360);
        RefreshFrame();
        // The non-client override makes the window bounds the client area.
        var content = DpiSize(1440, 900);
        Size = new Size(content.Width + Padding.Horizontal, content.Height + Padding.Vertical);
    }

    private Size DpiSize(int width, int height) => new(width * DeviceDpi / 96, height * DeviceDpi / 96);
    private int ResizeBorder => Math.Max(4, 4 * DeviceDpi / 96);

    private void RefreshFrame()
    {
        var workArea = Screen.FromControl(this).WorkingArea;
        if (WindowState == FormWindowState.Maximized)
        {
            // Windows maximizes the frame past the work area to hide its resize border.
            var visible = Rectangle.Intersect(ClientRectangle, RectangleToClient(workArea));
            if (!visible.IsEmpty)
                Padding = new Padding(visible.Left, visible.Top, ClientSize.Width - visible.Right, ClientSize.Height - visible.Bottom);
            return;
        }
        Padding = new Padding(ResizeBorder);
        if (WindowState == FormWindowState.Normal)
            MaximizedBounds = workArea;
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
