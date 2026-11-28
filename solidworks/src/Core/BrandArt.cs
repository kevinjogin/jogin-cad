using System;
using System.Collections.Generic;
using System.Globalization;

namespace OpenSketch.Sw.Core
{
    /// <summary>
    /// The KEVOS CAD names and mark for what people see in SOLIDWORKS and in the Companion. The mark (the KEVOS K in the
    /// logo's orange on a light rounded tile, the same as opensketch/brand.py mark_svg and the favicon) is drawn from
    /// these paths: no image files to ship, straight lines only, in the tile's own 32 x 32 units. The name beside it is plain text. Only plain
    /// numbers here, so the Linux tests compile it; the add-in and the Companion draw it with GDI+ (Shared/BrandDraw.cs).
    /// </summary>
    public static class BrandArt
    {
        public const string Product = "KEVOS CAD";
        public const string ShortProduct = "KEVOS CAD";
        public const string Companion = "KEVOS CAD Companion";
        public const string Package = "KEVOS CAD for SOLIDWORKS";
        /// <summary>Where the pages of the service are, for the task pane's link.</summary>
        public const string ServiceUrl = "https://kevos.com";

        /// <summary>The CommandManager tab. Tabs of earlier versions stay in SOLIDWORKS' settings until removed: "KEVOS"
        /// (0.11 and earlier), "CADOS" (0.12.0 to 0.12.2), "BIZOMAT" (0.13) and "JOGIN CAD" (0.14.0).</summary>
        public const string TabName = "KEVOS CAD";
        public static readonly string[] OldTabNames = { "KEVOS", "CADOS", "BIZOMAT", "JOGIN CAD" };

        /// <summary>The tabs to remove before the tab is made again: the earlier names, then this one.</summary>
        public static string[] TabsToReplace()
        {
            var all = new string[OldTabNames.Length + 1];
            OldTabNames.CopyTo(all, 0);
            all[OldTabNames.Length] = TabName;
            return all;
        }

        /// <summary>The tile's size in its own units; the tile's corner radius.</summary>
        public const float Tile = 32f, TileRadius = 7f;
        /// <summary>The K (two polygons, the logo's orange).</summary>
        public const string KPath = "M4.61 20.66L9.31 25.33L27.40 6.67L23.04 6.67L7.95 22.54L7.93 6.67L4.61 6.67Z" +
                                    "M19.53 19.90L23.07 23.55L27.40 23.55L21.62 17.76Z";

        // RGB: kevos.com's palette and the KEVOS logo's colours
        public static readonly int[] TileColour = { 246, 245, 241 }; // #f6f5f1, the mark's tile
        public static readonly int[] Orange = { 210, 68, 0 };        // #d24400, the K and the wordmark
        public static readonly int[] Navy = { 0, 40, 132 };          // #002884, the logo's navy: the name beside the mark
        public static readonly int[] Accent = { 194, 65, 12 };       // #c2410c, buttons (white text on it: 5.2:1)
        public static readonly int[] AccentHover = { 154, 52, 18 };  // #9a3412
        public static readonly int[] Ink = { 28, 27, 25 };           // #1c1b19
        public static readonly int[] Ink2 = { 58, 56, 51 };          // #3a3833
        public static readonly int[] Muted = { 105, 102, 95 };       // #69665f
        public static readonly int[] Paper = { 251, 250, 247 };      // #fbfaf7
        public static readonly int[] Line = { 229, 226, 219 };
        public static readonly int[] Blue = { 51, 102, 255 };        // #3366ff, the logo's blue: a dot only (never text)

        /// <summary>The closed polygons of a path of M, L and Z commands, each as x0, y0, x1, y1, ...</summary>
        public static List<float[]> Polygons(string d)
        {
            var polys = new List<float[]>();
            var cur = new List<float>();
            var i = 0;

            float Number()
            {
                while (i < d.Length && (d[i] == ' ' || d[i] == ',')) i++;
                var start = i;
                while (i < d.Length && (char.IsDigit(d[i]) || d[i] == '.' || d[i] == '-')) i++;
                if (start == i) throw new FormatException("a number was expected at " + start);
                return float.Parse(d.Substring(start, i - start), NumberStyles.Float, CultureInfo.InvariantCulture);
            }

            void Close()
            {
                if (cur.Count >= 6) polys.Add(cur.ToArray());
                cur.Clear();
            }

            while (i < d.Length)
            {
                var c = d[i];
                if (c == 'M')
                {
                    Close();
                    i++;
                    cur.Add(Number());
                    cur.Add(Number());
                }
                else if (c == 'L')
                {
                    i++;
                    cur.Add(Number());
                    cur.Add(Number());
                }
                else if (c == 'Z' || c == 'z')
                {
                    i++;
                    Close();
                }
                else if (char.IsWhiteSpace(c) || c == ',')
                {
                    i++;
                }
                else
                {
                    throw new FormatException("only M, L and Z are drawn (" + c + " at " + i + ")");
                }
            }
            Close();
            return polys;
        }
    }
}
