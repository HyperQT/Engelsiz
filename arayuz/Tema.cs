// How the Engelsiz window looks: colours and the controls that draw themselves.
// They derive from the ordinary Windows controls, so the keyboard and screen
// readers keep working. Same rules as Engelsiz.cs: C# 5, no typed backslashes.

using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace Engelsiz
{
    static class Theme
    {
        public static readonly Color Back = Color.FromArgb(16, 18, 25);
        public static readonly Color Side = Color.FromArgb(21, 24, 33);
        public static readonly Color Card = Color.FromArgb(27, 31, 42);
        public static readonly Color Field = Color.FromArgb(18, 21, 29);
        public static readonly Color Line = Color.FromArgb(45, 51, 67);
        public static readonly Color Hover = Color.FromArgb(38, 43, 57);
        public static readonly Color Text = Color.FromArgb(238, 241, 247);
        public static readonly Color Muted = Color.FromArgb(155, 163, 181);
        public static readonly Color Green = Color.FromArgb(52, 211, 153);
        public static readonly Color Orange = Color.FromArgb(251, 165, 70);
        public static readonly Color Gray = Color.FromArgb(118, 126, 146);
        public static readonly Color Red = Color.FromArgb(248, 128, 120);
        /** Text on a green button. */
        public static readonly Color OnGreen = Color.FromArgb(6, 40, 28);

        public static Font Regular(float size) { return new Font("Segoe UI", size); }
        public static Font Strong(float size) { return new Font("Segoe UI Semibold", size); }

        /** `amount` of `over` mixed into `under`; the controls are drawn without transparency. */
        public static Color Mix(Color under, Color over, float amount)
        {
            return Color.FromArgb(
                (int)(under.R + (over.R - under.R) * amount),
                (int)(under.G + (over.G - under.G) * amount),
                (int)(under.B + (over.B - under.B) * amount));
        }

        public static GraphicsPath Round(RectangleF box, float radius)
        {
            float d = Math.Min(radius * 2, Math.Min(box.Width, box.Height));
            var path = new GraphicsPath();
            path.AddArc(box.X, box.Y, d, d, 180, 90);
            path.AddArc(box.Right - d, box.Y, d, d, 270, 90);
            path.AddArc(box.Right - d, box.Bottom - d, d, d, 0, 90);
            path.AddArc(box.X, box.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }

        /** A filled rounded box with a thin edge, over `behind`. */
        public static void Box(Graphics g, Size size, Color behind, Color fill, Color edge, float radius)
        {
            float s = g.DpiX / 96f;
            g.Clear(behind);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            var box = new RectangleF(0.5f * s, 0.5f * s, size.Width - 1f * s - 0.5f, size.Height - 1f * s - 0.5f);
            using (GraphicsPath path = Round(box, radius * s))
            using (var brush = new SolidBrush(fill))
            using (var pen = new Pen(edge, s))
            {
                g.FillPath(brush, path);
                g.DrawPath(pen, path);
            }
        }

        /** The dotted box of old Windows, as a clean outline: where the keyboard is. */
        public static void FocusRing(Graphics g, Size size, float radius)
        {
            float s = g.DpiX / 96f;
            var box = new RectangleF(1.5f * s, 1.5f * s, size.Width - 3.5f * s, size.Height - 3.5f * s);
            using (GraphicsPath path = Round(box, radius * s))
            using (var pen = new Pen(Text, 1.5f * s)) g.DrawPath(pen, path);
        }

        [DllImport("dwmapi.dll")]
        static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);

        [DllImport("uxtheme.dll", CharSet = CharSet.Unicode)]
        static extern int SetWindowTheme(IntPtr window, string app, string ids);

        /** Dark title bar; on Windows 11 in exactly the window's colour. Older Windows ignores it. */
        public static void DarkTitleBar(IntPtr window)
        {
            try
            {
                int on = 1;
                if (DwmSetWindowAttribute(window, 20, ref on, 4) != 0) DwmSetWindowAttribute(window, 19, ref on, 4);
                int caption = ColorTranslator.ToWin32(Side);
                DwmSetWindowAttribute(window, 35, ref caption, 4);
            }
            catch (DllNotFoundException) { }
            catch (EntryPointNotFoundException) { }
        }

        public static void DarkScrollBars(Control control)
        {
            control.HandleCreated += delegate
            {
                try { SetWindowTheme(control.Handle, "DarkMode_Explorer", null); }
                catch (DllNotFoundException) { }
            };
        }
    }

    /** A rounded panel that groups one thing. */
    sealed class Card : Panel
    {
        public Color Fill = Theme.Card;
        public Color Edge = Theme.Line;
        public float Radius = 12f;

        public Card()
        {
            DoubleBuffered = true;
            ResizeRedraw = true;
            BackColor = Theme.Card;
        }

        protected override void OnPaintBackground(PaintEventArgs e)
        {
            Theme.Box(e.Graphics, Size, Parent == null ? Theme.Back : Parent.BackColor, Fill, Edge, Radius);
        }
    }

    /** Rounded button: green for the main action, outlined for the rest. */
    sealed class RoundButton : Button
    {
        bool primary;
        bool over;
        bool down;

        public bool Primary
        {
            get { return primary; }
            set { primary = value; Invalidate(); }
        }

        public RoundButton()
        {
            SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint |
                ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
            Font = Theme.Strong(9.5f);
            Cursor = Cursors.Hand;
        }

        protected override void OnMouseEnter(EventArgs e) { over = true; base.OnMouseEnter(e); Invalidate(); }
        protected override void OnMouseLeave(EventArgs e) { over = false; base.OnMouseLeave(e); Invalidate(); }
        protected override void OnMouseDown(MouseEventArgs e) { down = true; base.OnMouseDown(e); Invalidate(); }
        protected override void OnMouseUp(MouseEventArgs e) { down = false; base.OnMouseUp(e); Invalidate(); }

        protected override void OnPaint(PaintEventArgs e)
        {
            Color behind = Parent == null ? Theme.Card : Parent.BackColor;
            Color fill = primary ? Theme.Green : Theme.Hover;
            Color edge = primary ? Theme.Green : Theme.Line;
            Color text = primary ? Theme.OnGreen : Theme.Text;
            if (!Enabled)
            {
                fill = Theme.Mix(behind, fill, 0.4f);
                edge = fill;
                text = Theme.Muted;
            }
            else if (down) fill = Theme.Mix(fill, Color.Black, 0.18f);
            else if (over) fill = Theme.Mix(fill, Color.White, 0.10f);
            Theme.Box(e.Graphics, Size, behind, fill, edge, 9f);
            TextRenderer.DrawText(e.Graphics, Text, Font, ClientRectangle, text, fill,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine);
            if (Focused && ShowFocusCues) Theme.FocusRing(e.Graphics, Size, 8f);
        }
    }

    /** The big round on/off button; its colour is the state. */
    sealed class PowerButton : Button
    {
        readonly System.Windows.Forms.Timer spin = new System.Windows.Forms.Timer();
        Color color = Theme.Gray;
        bool busy;
        bool over;
        bool down;
        int angle;

        public PowerButton()
        {
            SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint |
                ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
            Cursor = Cursors.Hand;
            spin.Interval = 30;
            spin.Tick += delegate
            {
                angle = (angle + 7) % 360;
                if (Visible) Invalidate();
            };
        }

        public void SetState(Color newColor, bool working)
        {
            if (newColor == color && working == busy) return;
            color = newColor;
            busy = working;
            spin.Enabled = working;
            Invalidate();
        }

        protected override void OnMouseEnter(EventArgs e) { over = true; base.OnMouseEnter(e); Invalidate(); }
        protected override void OnMouseLeave(EventArgs e) { over = false; base.OnMouseLeave(e); Invalidate(); }
        protected override void OnMouseDown(MouseEventArgs e) { down = true; base.OnMouseDown(e); Invalidate(); }
        protected override void OnMouseUp(MouseEventArgs e) { down = false; base.OnMouseUp(e); Invalidate(); }

        static RectangleF Circle(float centre, float radius)
        {
            return new RectangleF(centre - radius, centre - radius, radius * 2, radius * 2);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            Color behind = Parent == null ? Theme.Side : Parent.BackColor;
            g.Clear(behind);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            float half = Math.Min(Width, Height) / 2f - 1f;
            float centre = Math.Min(Width, Height) / 2f;
            bool lit = color != Theme.Gray;

            // A soft glow: the further out, the fainter.
            if (lit)
            {
                const int steps = 14;
                for (int i = 0; i < steps; i++)
                {
                    float part = i / (float)steps;
                    float radius = half - (half * 0.26f) * part;
                    using (var brush = new SolidBrush(Theme.Mix(behind, color, 0.16f * part * part + 0.005f)))
                        g.FillEllipse(brush, Circle(centre, radius));
                }
            }

            float body = half * 0.74f;
            Color face = Theme.Mix(Theme.Card, color, lit ? 0.14f : 0f);
            if (!Enabled) face = Theme.Card;
            else if (down) face = Theme.Mix(face, Color.Black, 0.2f);
            else if (over) face = Theme.Mix(face, Color.White, 0.06f);
            using (var brush = new SolidBrush(face)) g.FillEllipse(brush, Circle(centre, body));

            float ring = half * 0.045f;
            using (var pen = new Pen(busy ? Theme.Line : lit ? color : Theme.Line, ring))
                g.DrawEllipse(pen, Circle(centre, body));
            if (busy)
            {
                using (var pen = new Pen(Theme.Green, ring))
                {
                    pen.StartCap = LineCap.Round;
                    pen.EndCap = LineCap.Round;
                    g.DrawArc(pen, Circle(centre, body), angle, 90);
                }
            }

            // The power sign.
            Color sign = lit ? color : Theme.Muted;
            float size = half * 0.27f;
            using (var pen = new Pen(sign, half * 0.075f))
            {
                pen.StartCap = LineCap.Round;
                pen.EndCap = LineCap.Round;
                g.DrawArc(pen, Circle(centre, size), -52, 284);
                g.DrawLine(pen, centre, centre - size * 1.22f, centre, centre - size * 0.12f);
            }
            if (Focused && ShowFocusCues)
                using (var pen = new Pen(Theme.Text, half * 0.02f)) g.DrawEllipse(pen, Circle(centre, body + ring * 1.8f));
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) spin.Dispose();
            base.Dispose(disposing);
        }
    }

    /** A check box drawn as a sliding switch. */
    sealed class Switch : CheckBox
    {
        public Switch()
        {
            SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint |
                ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
            AutoSize = false;
            Cursor = Cursors.Hand;
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            Color behind = Parent == null ? Theme.Card : Parent.BackColor;
            Color track = Checked ? Theme.Green : Theme.Line;
            Theme.Box(g, Size, behind, track, track, Height / 2f);
            float gap = Height * 0.15f;
            float knob = Height - gap * 2;
            float x = Checked ? Width - gap - knob - 1 : gap;
            using (var brush = new SolidBrush(Checked ? Theme.OnGreen : Theme.Text)) g.FillEllipse(brush, x, gap - 0.5f, knob, knob);
            if (Focused && ShowFocusCues) Theme.FocusRing(g, Size, Height / 2f);
        }
    }

    /** One of the page names at the top; the chosen one is lit. */
    sealed class PageTab : RadioButton
    {
        bool over;

        public PageTab()
        {
            SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint |
                ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
            Appearance = Appearance.Button;
            AutoSize = false;
            Font = Theme.Strong(9.5f);
            Cursor = Cursors.Hand;
        }

        protected override void OnMouseEnter(EventArgs e) { over = true; base.OnMouseEnter(e); Invalidate(); }
        protected override void OnMouseLeave(EventArgs e) { over = false; base.OnMouseLeave(e); Invalidate(); }

        protected override void OnPaint(PaintEventArgs e)
        {
            Color behind = Parent == null ? Theme.Back : Parent.BackColor;
            Color fill = Checked ? Theme.Hover : behind;
            Theme.Box(e.Graphics, Size, behind, fill, fill, 9f);
            TextRenderer.DrawText(e.Graphics, Text, Font, ClientRectangle, Checked || over ? Theme.Text : Theme.Muted, fill,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine);
            if (Focused && ShowFocusCues) Theme.FocusRing(e.Graphics, Size, 8f);
        }
    }

    /** The opened sites, one per line, with the time on the right. */
    sealed class SiteList : ListBox
    {
        readonly List<string[]> rows = new List<string[]>();

        public SiteList()
        {
            DrawMode = DrawMode.OwnerDrawFixed;
            BorderStyle = BorderStyle.None;
            BackColor = Theme.Card;
            ForeColor = Theme.Text;
            Font = Theme.Regular(10f);
            IntegralHeight = false;
            Theme.DarkScrollBars(this);
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            using (Graphics g = CreateGraphics()) ItemHeight = (int)(36 * g.DpiY / 96f);
            base.OnHandleCreated(e);
        }

        /** Each row: site, time. */
        public void Fill(List<string[]> newRows)
        {
            BeginUpdate();
            rows.Clear();
            Items.Clear();
            rows.AddRange(newRows);
            foreach (string[] row in rows) Items.Add(row[0] + ", " + row[1]);
            EndUpdate();
        }

        protected override void OnDrawItem(DrawItemEventArgs e)
        {
            if (e.Index < 0 || e.Index >= rows.Count) return;
            Graphics g = e.Graphics;
            float s = g.DpiX / 96f;
            bool chosen = (e.State & DrawItemState.Selected) != 0 && Focused;
            Color back = chosen ? Theme.Hover : Theme.Card;
            using (var brush = new SolidBrush(back)) g.FillRectangle(brush, e.Bounds);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            float dot = 8 * s;
            using (var brush = new SolidBrush(Theme.Green))
                g.FillEllipse(brush, e.Bounds.X + 6 * s, e.Bounds.Y + (e.Bounds.Height - dot) / 2, dot, dot);
            int left = (int)(26 * s);
            int timeWidth = (int)(64 * s);
            const TextFormatFlags flags = TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine |
                TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix;
            var name = new Rectangle(e.Bounds.X + left, e.Bounds.Y, e.Bounds.Width - left - timeWidth, e.Bounds.Height);
            var time = new Rectangle(e.Bounds.Right - timeWidth, e.Bounds.Y, timeWidth - (int)(6 * s), e.Bounds.Height);
            TextRenderer.DrawText(g, rows[e.Index][0], Font, name, Theme.Text, back, flags);
            TextRenderer.DrawText(g, rows[e.Index][1], Font, time, Theme.Muted, back, flags | TextFormatFlags.Right);
            using (var pen = new Pen(Theme.Line)) g.DrawLine(pen, e.Bounds.X, e.Bounds.Bottom - 1, e.Bounds.Right, e.Bounds.Bottom - 1);
        }
    }
}
