using System.Drawing.Drawing2D;
using System.Drawing.Imaging;

namespace WallpaperMotion;

internal static class Scene
{
    public static Bitmap Prepare(string path, string fill, Size size, Rectangle screen)
    {
        using var image = Image.FromFile(path);
        var bitmap = new Bitmap(size.Width, size.Height, PixelFormat.Format32bppPArgb);
        using var graphics = Graphics.FromImage(bitmap);
        graphics.Clear(Color.Black);
        graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
        float nativeScale = (float)size.Width / screen.Width;
        if (fill == "tile")
        {
            using var brush = new TextureBrush(image);
            brush.ScaleTransform(nativeScale, nativeScale);
            graphics.FillRectangle(brush, new Rectangle(Point.Empty, size));
        }
        else if (fill == "stretch")
        {
            graphics.DrawImage(image, new Rectangle(Point.Empty, size));
        }
        else
        {
            Rectangle area = fill == "span" ? SystemInformation.VirtualScreen : screen;
            float widthRatio = nativeScale * area.Width / image.Width;
            float heightRatio = nativeScale * area.Height / image.Height;
            float scale = fill is "fit" ? Math.Min(widthRatio, heightRatio)
                : fill is "center" ? nativeScale : Math.Max(widthRatio, heightRatio);
            float width = image.Width * scale;
            float height = image.Height * scale;
            float x = (area.X - screen.X + area.Width / 2f) * nativeScale - width / 2;
            float y = (area.Y - screen.Y + area.Height / 2f) * nativeScale - height / 2;
            graphics.DrawImage(image, new RectangleF(x, y, width, height));
        }
        return bitmap;
    }

    public static Bitmap Blur(Bitmap image, int width)
    {
        using var small = new Bitmap(width, Math.Max(1, width * image.Height / image.Width));
        using (var graphics = Graphics.FromImage(small))
        {
            graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
            graphics.DrawImage(image, new Rectangle(Point.Empty, small.Size));
        }
        var blurred = new Bitmap(image.Width, image.Height, PixelFormat.Format32bppPArgb);
        using var painter = Graphics.FromImage(blurred);
        using var attributes = new ImageAttributes();
        attributes.SetWrapMode(WrapMode.TileFlipXY);
        painter.InterpolationMode = InterpolationMode.HighQualityBicubic;
        painter.DrawImage(small, new Rectangle(Point.Empty, image.Size), 0, 0, small.Width, small.Height, GraphicsUnit.Pixel, attributes);
        return blurred;
    }

    public static Color Accent(string? path)
    {
        if (string.IsNullOrEmpty(path)) return Color.LightSkyBlue;
        using var original = Image.FromFile(path);
        using var sample = new Bitmap(original, 8, 8);
        int red = 0, green = 0, blue = 0, total = 0;
        for (int x = 0; x < sample.Width; x++)
        for (int y = 0; y < sample.Height; y++)
        {
            var pixel = sample.GetPixel(x, y);
            int weight = 20 + (Math.Max(pixel.R, Math.Max(pixel.G, pixel.B)) - Math.Min(pixel.R, Math.Min(pixel.G, pixel.B)));
            red += pixel.R * weight; green += pixel.G * weight; blue += pixel.B * weight; total += weight;
        }
        return Color.FromArgb(65 + red / total * 3 / 4, 65 + green / total * 3 / 4, 65 + blue / total * 3 / 4);
    }

    public static Color Mix(Color first, Color second, double amount) => Color.FromArgb(
        (int)(first.R + (second.R - first.R) * amount),
        (int)(first.G + (second.G - first.G) * amount),
        (int)(first.B + (second.B - first.B) * amount));

    public static void Blend(Graphics graphics, Bitmap image, float opacity)
    {
        if (opacity <= 0) return;
        if (opacity >= 1) { graphics.DrawImageUnscaled(image, 0, 0); return; }
        using var attributes = new ImageAttributes();
        attributes.SetColorMatrix(new ColorMatrix { Matrix33 = opacity });
        graphics.DrawImage(image, new Rectangle(Point.Empty, image.Size), 0, 0, image.Width, image.Height, GraphicsUnit.Pixel, attributes);
    }
}
