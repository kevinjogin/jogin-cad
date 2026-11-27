using System;
using System.Collections.Generic;
using System.Globalization;

namespace OpenSketch.Sw.Core
{
    /// <summary>
    /// The JOGIN CAD names and mark for what people see in SOLIDWORKS and in the Companion. The mark (a white J with an
    /// accent bar on a dark rounded tile, the same as opensketch/brand.py mark_svg) is drawn from these paths: no image
    /// files to ship, straight lines only, in the tile's own 32 x 32 units. The name beside it is plain text. Only plain
    /// numbers here, so the Linux tests compile it; the add-in and the Companion draw it with GDI+ (Shared/BrandDraw.cs).
    /// </summary>
    public static class BrandArt
    {
        public const string Product = "JOGIN CAD";
        public const string ShortProduct = "JOGIN CAD";
        public const string Companion = "JOGIN CAD Companion";
        public const string Package = "JOGIN CAD for SOLIDWORKS";
        /// <summary>Where the pages of the service are, for the task pane's link.</summary>
        public const string ServiceUrl = "https://msp.kevinjogincom.workers.dev";

        /// <summary>The CommandManager tab. Tabs of earlier versions stay in SOLIDWORKS' settings until removed: "KEVOS"
        /// (0.11 and earlier), "CADOS" (0.12.0 to 0.12.2) and "BIZOMAT" (0.13).</summary>
        public const string TabName = "JOGIN CAD";
        public static readonly string[] OldTabNames = { "KEVOS", "CADOS", "BIZOMAT" };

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
        /// <summary>The J (white), a stroke 3.4 units wide with round ends.</summary>
        public const string JPath = "M21.20 8.00L21.20 18.20L21.10 19.36L20.80 20.49L20.30 21.55L19.63 22.51L18.81 23.33L17.85 24.00L16.79 24.50L15.66 24.80L14.50 24.90L13.34 24.80L12.21 24.50L11.15 24.00L10.19 23.33L9.37 22.51L8.70 21.55L8.20 20.49L7.90 19.36L7.80 18.20L7.93 17.55L8.30 17.00L8.85 16.63L9.50 16.50L10.15 16.63L10.70 17.00L11.07 17.55L11.20 18.20L11.25 18.77L11.40 19.33L11.64 19.85L11.97 20.32L12.38 20.73L12.85 21.06L13.37 21.30L13.93 21.45L14.50 21.50L15.07 21.45L15.63 21.30L16.15 21.06L16.62 20.73L17.03 20.32L17.36 19.85L17.60 19.33L17.75 18.77L17.80 18.20L17.80 8.00L17.93 7.35L18.30 6.80L18.85 6.43L19.50 6.30L20.15 6.43L20.70 6.80L21.07 7.35Z";
        /// <summary>The accent bar over the J.</summary>
        public const string BarPath = "M15.50 6.30L23.50 6.30L24.15 6.43L24.70 6.80L25.07 7.35L25.20 8.00L25.07 8.65L24.70 9.20L24.15 9.57L23.50 9.70L15.50 9.70L14.85 9.57L14.30 9.20L13.93 8.65L13.80 8.00L13.93 7.35L14.30 6.80L14.85 6.43Z";

        // RGB
        public static readonly int[] Navy = { 10, 31, 51 };        // #0a1f33, the tile
        public static readonly int[] Teal = { 15, 118, 110 };      // #0f766e, buttons, links
        public static readonly int[] TealHover = { 17, 94, 89 };   // #115e59
        public static readonly int[] TealMark = { 20, 184, 166 };  // #14b8a6, the accent bar of the mark
        public static readonly int[] Ink = { 14, 23, 38 };         // #0e1726
        public static readonly int[] Ink2 = { 51, 65, 85 };        // #334155
        public static readonly int[] Muted = { 86, 101, 122 };     // #56657a
        public static readonly int[] Paper = { 247, 249, 251 };    // #f7f9fb
        public static readonly int[] Line = { 226, 232, 240 };
        public static readonly int[] Amber = { 245, 158, 11 };     // #f59e0b, the signal colour (never text)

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
