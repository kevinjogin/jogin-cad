using System;
using System.Drawing;
using System.Drawing.Drawing2D;

namespace OpenSketch.Sw.Core
{
    /// <summary>
    /// The KEVOS CAD mark (Core/BrandArt.cs) and name drawn with GDI+: the add-in's icons and task pane, and the
    /// Companion's tray icon. Compiled into those two Windows programs only (the Linux tests compile Core, which has no
    /// drawing in it). Callers draw inside their own try/catch: nothing here may close SOLIDWORKS.
    /// </summary>
    static class BrandDraw
    {
        public static Color C(int[] rgb) => Color.FromArgb(rgb[0], rgb[1], rgb[2]);

        static GraphicsPath PathOf(string d, float scale, float dx, float dy)
        {
            var p = new GraphicsPath(FillMode.Alternate);   // even-odd, as the SVG
            foreach (var poly in BrandArt.Polygons(d))
            {
                var pts = new PointF[poly.Length / 2];
                for (var k = 0; k < pts.Length; k++) pts[k] = new PointF(dx + poly[2 * k] * scale, dy + poly[2 * k + 1] * scale);
                p.AddPolygon(pts);
            }
            return p;
        }

        public static GraphicsPath Rounded(RectangleF r, float rad)
        {
            var p = new GraphicsPath();
            var d = rad * 2;
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }

        /// <summary>The mark: the orange KEVOS K on the light rounded tile (as the favicon), filling `r`.</summary>
        public static void Mark(Graphics g, RectangleF r)
        {
            var s = r.Width / BrandArt.Tile;
            using (var tile = Rounded(r, BrandArt.TileRadius * s))
            using (var light = new SolidBrush(C(BrandArt.TileColour)))
            using (var edge = new Pen(C(BrandArt.Line), Math.Max(1f, s * 0.6f)))
            {
                g.FillPath(light, tile);
                g.DrawPath(edge, tile);
            }
            using (var k = PathOf(BrandArt.KPath, s, r.X, r.Y))
            using (var orange = new SolidBrush(C(BrandArt.Orange)))
                g.FillPath(orange, k);
        }

        /// <summary>The mark and the name "KEVOS CAD", `height` pixels tall, at (x, y). Returns the width drawn.</summary>
        public static float Wordmark(Graphics g, float x, float y, float height)
        {
            Mark(g, new RectangleF(x, y, height, height));
            using (var f = new Font("Segoe UI Semibold", height * 0.78f, GraphicsUnit.Pixel))
            using (var navy = new SolidBrush(C(BrandArt.Navy)))
            {
                var tx = x + height * 1.35f;
                g.DrawString(BrandArt.Product, f, navy, tx, y - height * 0.08f);
                return tx - x + g.MeasureString(BrandArt.Product, f).Width;
            }
        }
    }
}
