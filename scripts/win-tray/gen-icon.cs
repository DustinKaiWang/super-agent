// gen-icon.cs — Zero-dependency Windows icon generator for Super Agent.
//
// Renders the exact geometry from docs/logo/super_agent_pelican_badge.svg
// (viewBox 0 0 512 512):
//   - squircle app-icon container rect(44,44,424,424,r108) with badgeBg gradient
//       #1E1B4B 0% -> #0F172A 55% -> #0C4A6E 100%  (gradient axis 56,56 -> 456,456)
//   - inner outline rect(48,48,416,416,r104) stroke #38BDF8 opacity 0.22 width 4
//   - pelican pouch path filled beakPouchGrad
//       #FBBF24 0% -> #F97316 55% -> #EA580C 100%  (axis 230,148 -> 424,296)
//   - upper beak path filled #FDE047
//   - pelican head/neck/body path filled birdGrad
//       #FFFFFF 0% -> #E0F2FE 100%  (axis 120,120 -> 340,390)
//   - wing cutout accent #38BDF8 @ 0.85
//   - eye (#0F172A + #FFFFFF) and three operator dots (#38BDF8/#818CF8/#34D399)
//   - transparent background outside the squircle (Color.Transparent)
//
// Gradients: GDI+ LinearGradientBrush defaults to WrapMode.Tile, which can wrap
// at the fill edge and produce a hard diagonal seam. To emulate SVG's default
// spreadMethod="pad", every gradient is drawn on an axis extended one full
// length beyond each endpoint (q1 = p1 - d, q2 = p2 + d) and its ColorBlend is
// padded with the endpoint color at offsets 0 and 1, remapping each original
// stop t to (1 + t) / 3 so the visible fill only samples the padded middle.
//
// Writes a standard multi-size .ico containing PNG entries for
//   256/128/64/48/32/24/16 pixels.
//
// Build (no external deps, .NET Framework in-box compiler):
//   csc.exe /nologo /target:exe /codepage:65001 /out:gen-icon.exe gen-icon.cs /r:System.dll /r:System.Drawing.dll
// Usage:
//   gen-icon.exe [output.ico]
//   gen-icon.exe output.png [--size=1024]   // standalone anti-aliased PNG
//                                           // (e.g. build/icon-1024.png for macOS)
//
// Kept C# 5 compatible (targets the in-box Framework64 csc.exe compiler).

using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;

internal static class IconGen
{
    private static readonly int[] Sizes = { 256, 128, 64, 48, 32, 24, 16 };

    private static int Main(string[] args)
    {
        string outPath = (args != null && args.Length > 0) ? args[0] : "super-agent-node.ico";

        // Standalone PNG mode: write a single anti-aliased PNG at any size
        // (default 1024) instead of the multi-size .ico bundle.
        if (outPath.EndsWith(".png", StringComparison.OrdinalIgnoreCase))
        {
            int size = 1024;
            for (int i = 1; (args != null) && i < args.Length; i++)
            {
                const string prefix = "--size=";
                if (args[i].StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                {
                    int parsed;
                    if (int.TryParse(args[i].Substring(prefix.Length), out parsed) && parsed > 0)
                    {
                        size = parsed;
                    }
                }
            }
            File.WriteAllBytes(outPath, RenderPng(size));
            Console.WriteLine("Icon PNG written: " + Path.GetFullPath(outPath) + " (" + size + "x" + size + ")");
            return 0;
        }

        byte[][] png = new byte[Sizes.Length][];
        for (int i = 0; i < Sizes.Length; i++)
        {
            png[i] = RenderPng(Sizes[i]);
        }

        using (FileStream fs = new FileStream(outPath, FileMode.Create, FileAccess.Write))
        using (BinaryWriter bw = new BinaryWriter(fs))
        {
            bw.Write((ushort)0);              // reserved
            bw.Write((ushort)1);              // type: icon
            bw.Write((ushort)Sizes.Length);   // image count

            long offset = 6 + 16L * Sizes.Length;
            for (int i = 0; i < Sizes.Length; i++)
            {
                int s = Sizes[i];
                bw.Write((byte)(s >= 256 ? 0 : s)); // width (0 => 256)
                bw.Write((byte)(s >= 256 ? 0 : s)); // height (0 => 256)
                bw.Write((byte)0);                  // palette colors
                bw.Write((byte)0);                  // reserved
                bw.Write((ushort)1);                // color planes
                bw.Write((ushort)32);               // bits per pixel
                bw.Write((uint)png[i].Length);      // bytes in resource
                bw.Write((uint)offset);             // offset
                offset += png[i].Length;
            }

            for (int i = 0; i < Sizes.Length; i++)
            {
                bw.Write(png[i]);
            }
            bw.Flush();
        }

        Console.WriteLine("Icon written: " + Path.GetFullPath(outPath));
        return 0;
    }

    private static byte[] RenderPng(int size)
    {
        using (Bitmap bmp = new Bitmap(size, size, PixelFormat.Format32bppArgb))
        using (Graphics g = Graphics.FromImage(bmp))
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.Clear(Color.Transparent);

            float s = size / 512f;
            DrawLogo(g, s);

            using (MemoryStream ms = new MemoryStream())
            {
                bmp.Save(ms, ImageFormat.Png);
                return ms.ToArray();
            }
        }
    }

    private static void DrawLogo(Graphics g, float s)
    {
        // Badge backdrop (squircle container) — badgeBg.
        using (LinearGradientBrush badgeBg = MakeGrad(P(56, 56, s), P(456, 456, s),
                   new int[] { 0x1E1B4B, 0x0F172A, 0x0C4A6E }, new float[] { 0f, 0.55f, 1f }, 255))
        using (GraphicsPath badge = RoundRect(44 * s, 44 * s, 424 * s, 424 * s, 108 * s))
        {
            g.FillPath(badgeBg, badge);
        }

        // Inner outline — stroke #38BDF8 @ 0.22, width 4.
        using (GraphicsPath outline = RoundRect(48 * s, 48 * s, 416 * s, 416 * s, 104 * s))
        using (Pen innerPen = new Pen(Color.FromArgb(56, 0x38, 0xBD, 0xF8), 4f * s))
        {
            g.DrawPath(innerPen, outline);
        }

        // Pelican pouch — beakPouchGrad.
        using (LinearGradientBrush beakPouchGrad = MakeGrad(P(230, 148, s), P(424, 296, s),
                   new int[] { 0xFBBF24, 0xF97316, 0xEA580C }, new float[] { 0f, 0.55f, 1f }, 255))
        using (GraphicsPath pouch = BuildPouch(s))
        {
            g.FillPath(beakPouchGrad, pouch);
        }

        // Upper beak — solid #FDE047.
        using (GraphicsPath beak = BuildBeak(s))
        using (SolidBrush beakBrush = new SolidBrush(Color.FromArgb(255, 0xFD, 0xE0, 0x47)))
        {
            g.FillPath(beakBrush, beak);
        }

        // Pelican head/neck/body — birdGrad.
        using (LinearGradientBrush birdGrad = MakeGrad(P(120, 120, s), P(340, 390, s),
                   new int[] { 0xFFFFFF, 0xE0F2FE }, new float[] { 0f, 1f }, 255))
        using (GraphicsPath bird = BuildBird(s))
        {
            g.FillPath(birdGrad, bird);
        }

        // Wing cutout accent — #38BDF8 @ 0.85.
        using (GraphicsPath wing = BuildWing(s))
        using (SolidBrush wingBrush = new SolidBrush(Color.FromArgb(217, 0x38, 0xBD, 0xF8)))
        {
            g.FillPath(wingBrush, wing);
        }

        // Eye — dark pupil with white highlight.
        using (SolidBrush eyeDark = new SolidBrush(Color.FromArgb(255, 0x0F, 0x17, 0x2A)))
        {
            FillCircle(g, eyeDark, 212, 172, 9.5f, s);
        }
        using (SolidBrush eyeLight = new SolidBrush(Color.FromArgb(255, 0xFF, 0xFF, 0xFF)))
        {
            FillCircle(g, eyeLight, 215, 169, 3f, s);
        }

        // Three operator dots orbiting above the beak.
        using (SolidBrush dot1 = new SolidBrush(Color.FromArgb(255, 0x38, 0xBD, 0xF8)))
        {
            FillCircle(g, dot1, 298, 126, 10f, s);
        }
        using (SolidBrush dot2 = new SolidBrush(Color.FromArgb(255, 0x81, 0x8C, 0xF8)))
        {
            FillCircle(g, dot2, 338, 136, 8f, s);
        }
        using (SolidBrush dot3 = new SolidBrush(Color.FromArgb(255, 0x34, 0xD3, 0x99)))
        {
            FillCircle(g, dot3, 372, 150, 6.5f, s);
        }
    }

    // Pelican pouch: M 232 192 L 404 198 C 394 258,344 298,278 292
    //               C 244 289,222 266,218 232 Z
    private static GraphicsPath BuildPouch(float s)
    {
        GraphicsPath path = new GraphicsPath();
        path.StartFigure();
        path.AddLine(P(232, 192, s), P(404, 198, s));
        path.AddBezier(P(404, 198, s), P(394, 258, s), P(344, 298, s), P(278, 292, s));
        path.AddBezier(P(278, 292, s), P(244, 289, s), P(222, 266, s), P(218, 232, s));
        path.CloseFigure();
        return path;
    }

    // Upper beak: M 226 152 C 278 152,356 168,408 186
    //             C 414 188,415 196,408 202 C 405 205,399 204,396 198
    //             L 228 194 Z
    private static GraphicsPath BuildBeak(float s)
    {
        GraphicsPath path = new GraphicsPath();
        path.StartFigure();
        path.AddBezier(P(226, 152, s), P(278, 152, s), P(356, 168, s), P(408, 186, s));
        path.AddBezier(P(408, 186, s), P(414, 188, s), P(415, 196, s), P(408, 202, s));
        path.AddBezier(P(408, 202, s), P(405, 205, s), P(399, 204, s), P(396, 198, s));
        path.AddLine(P(396, 198, s), P(228, 194, s));
        path.CloseFigure();
        return path;
    }

    // Head/neck/body: M 206 136
    //   C 232 136,248 152,248 176  C 248 198,236 218,232 238
    //   C 228 260,250 288,268 312  C 288 338,282 376,250 394
    //   C 212 414,148 408,114 374  C 102 362,96 348,94 338
    //   C 110 338,126 328,134 312   C 128 272,140 226,160 192
    //   C 166 180,166 170,160 162   L 148 154
    //   C 166 148,180 136,206 136 Z
    private static GraphicsPath BuildBird(float s)
    {
        GraphicsPath path = new GraphicsPath();
        path.StartFigure();
        path.AddBezier(P(206, 136, s), P(232, 136, s), P(248, 152, s), P(248, 176, s));
        path.AddBezier(P(248, 176, s), P(248, 198, s), P(236, 218, s), P(232, 238, s));
        path.AddBezier(P(232, 238, s), P(228, 260, s), P(250, 288, s), P(268, 312, s));
        path.AddBezier(P(268, 312, s), P(288, 338, s), P(282, 376, s), P(250, 394, s));
        path.AddBezier(P(250, 394, s), P(212, 414, s), P(148, 408, s), P(114, 374, s));
        path.AddBezier(P(114, 374, s), P(102, 362, s), P(96, 348, s), P(94, 338, s));
        path.AddBezier(P(94, 338, s), P(110, 338, s), P(126, 328, s), P(134, 312, s));
        path.AddBezier(P(134, 312, s), P(128, 272, s), P(140, 226, s), P(160, 192, s));
        path.AddBezier(P(160, 192, s), P(166, 180, s), P(166, 170, s), P(160, 162, s));
        path.AddLine(P(160, 162, s), P(148, 154, s));
        path.AddBezier(P(148, 154, s), P(166, 148, s), P(180, 136, s), P(206, 136, s));
        path.CloseFigure();
        return path;
    }

    // Wing accent: M 220 296 C 186 298,152 318,130 348 C 166 346,204 332,232 312 Z
    private static GraphicsPath BuildWing(float s)
    {
        GraphicsPath path = new GraphicsPath();
        path.StartFigure();
        path.AddBezier(P(220, 296, s), P(186, 298, s), P(152, 318, s), P(130, 348, s));
        path.AddBezier(P(130, 348, s), P(166, 346, s), P(204, 332, s), P(232, 312, s));
        path.CloseFigure();
        return path;
    }

    private static void FillCircle(Graphics g, Brush brush, float cx, float cy, float r, float s)
    {
        float d = r * 2f * s;
        g.FillEllipse(brush, cx * s - r * s, cy * s - r * s, d, d);
    }

    private static GraphicsPath RoundRect(float x, float y, float w, float h, float r)
    {
        GraphicsPath path = new GraphicsPath();
        float d = r * 2f;
        path.AddArc(x, y, d, d, 180, 90);
        path.AddArc(x + w - d, y, d, d, 270, 90);
        path.AddArc(x + w - d, y + h - d, d, d, 0, 90);
        path.AddArc(x, y + h - d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }

    // Builds a padded linear gradient that emulates SVG spreadMethod="pad":
    // the axis is extended one full length on both ends and the color blend is
    // padded with endpoint colors at 0/1 so GDI+ never wraps at the fill edge.
    private static LinearGradientBrush MakeGrad(PointF p1, PointF p2,
        int[] rgb, float[] pos, int alpha)
    {
        float dx = p2.X - p1.X;
        float dy = p2.Y - p1.Y;
        PointF q1 = new PointF(p1.X - dx, p1.Y - dy);
        PointF q2 = new PointF(p2.X + dx, p2.Y + dy);

        int n = rgb.Length;
        Color[] colors = new Color[n + 2];
        float[] positions = new float[n + 2];

        colors[0] = Color.FromArgb(alpha, (rgb[0] >> 16) & 0xFF, (rgb[0] >> 8) & 0xFF, rgb[0] & 0xFF);
        positions[0] = 0f;
        for (int i = 0; i < n; i++)
        {
            colors[i + 1] = Color.FromArgb(alpha,
                (rgb[i] >> 16) & 0xFF, (rgb[i] >> 8) & 0xFF, rgb[i] & 0xFF);
            positions[i + 1] = (1f + pos[i]) / 3f;
        }
        colors[n + 1] = Color.FromArgb(alpha,
            (rgb[n - 1] >> 16) & 0xFF, (rgb[n - 1] >> 8) & 0xFF, rgb[n - 1] & 0xFF);
        positions[n + 1] = 1f;

        LinearGradientBrush brush = new LinearGradientBrush(q1, q2, colors[0], colors[n + 1]);
        ColorBlend blend = new ColorBlend();
        blend.Colors = colors;
        blend.Positions = positions;
        brush.InterpolationColors = blend;
        return brush;
    }

    private static PointF P(float x, float y, float s)
    {
        return new PointF(x * s, y * s);
    }
}
