using System.Diagnostics;

namespace KidsLock;

/// <summary>
/// 잠금 화면. 기기 전체 잠금이면 모든 모니터를 덮고, 앱 하나만 막힌 경우엔 안내 후 닫을 수 있다.
/// 허용 앱 실행 · 부모님께 조르기 · 부모 PIN 을 제공한다. reason=None 이면 '미리 조르기' 화면.
/// </summary>
public class LockForm : Form
{
    static readonly Color Bg = Color.FromArgb(58, 79, 196);
    static readonly Font Big = new("Malgun Gothic", 26, FontStyle.Bold);
    static readonly Font Mid = new("Malgun Gothic", 13);
    static readonly Font Small = new("Malgun Gothic", 10.5f);
    static readonly Font Emoji = new("Segoe UI Emoji", 48);

    readonly Guard guard;
    readonly List<Form> covers = new();
    readonly Label emoji = new(), title = new(), detail = new(), status = new(), info = new();
    readonly FlowLayoutPanel appsPanel = new(), minutesPanel = new();
    readonly TextBox message = new();
    readonly Button send = new(), pinBtn = new(), closeBtn = new();
    readonly Label begTitle = new(), appsTitle = new();
    readonly Panel begPanel = new();
    string? target;
    Reason reason;
    int minutes = 30;
    bool sending;
    string appsKey = "";
    DateTime hiddenAt = DateTime.MinValue;

    public bool DeviceWide => reason.DeviceWide();

    public LockForm(Guard guard)
    {
        this.guard = guard;
        Text = "키즈락";
        Icon = AppIcon.Get();
        FormBorderStyle = FormBorderStyle.None;
        BackColor = Bg;
        ForeColor = Color.White;
        ShowInTaskbar = false;
        TopMost = true;
        StartPosition = FormStartPosition.Manual;
        KeyPreview = true;
        AutoScaleMode = AutoScaleMode.Dpi;

        var col = new FlowLayoutPanel
        {
            FlowDirection = FlowDirection.TopDown, WrapContents = false, AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink, BackColor = Color.Transparent, Padding = new Padding(10),
        };
        void Add(Control c, Font f, int top = 6)
        {
            c.Font = f; c.ForeColor = Color.White; c.AutoSize = true; c.Margin = new Padding(0, top, 0, 0);
            col.Controls.Add(c);
        }
        Add(emoji, Emoji, 0);
        Add(title, Big);
        Add(detail, Mid);
        Add(appsTitle, Small, 24); appsTitle.Text = "쓸 수 있는 프로그램";
        appsPanel.AutoSize = true; appsPanel.MaximumSize = new Size(760, 0); appsPanel.Margin = new Padding(0, 6, 0, 0);
        col.Controls.Add(appsPanel);

        // 조르기
        begPanel.BackColor = Color.FromArgb(80, 100, 210);
        begPanel.Size = new Size(560, 250);
        begPanel.Margin = new Padding(0, 24, 0, 0);
        begPanel.Padding = new Padding(16);
        begTitle.Font = new Font("Malgun Gothic", 14, FontStyle.Bold); begTitle.AutoSize = true; begTitle.Location = new Point(16, 14);
        status.Font = Small; status.AutoSize = true; status.MaximumSize = new Size(520, 0); status.Location = new Point(16, 46);
        minutesPanel.Location = new Point(16, 80); minutesPanel.Size = new Size(520, 40);
        foreach (var m in new[] { 15, 30, 60 })
        {
            var b = new Button { Text = m == 60 ? "1시간" : $"{m}분", Tag = m, Size = new Size(90, 34), FlatStyle = FlatStyle.Flat, Font = Small };
            b.Click += (_, _) => { minutes = (int)b.Tag!; PaintMinutes(); };
            minutesPanel.Controls.Add(b);
        }
        message.Location = new Point(16, 126); message.Size = new Size(520, 30); message.Font = Mid; message.MaxLength = 100;
        message.PlaceholderText = "왜 필요한지 적어 보세요 (예: 숙제 다 했어요!)";
        send.Location = new Point(16, 168); send.Size = new Size(520, 40); send.Text = "부모님께 조르기";
        send.Font = new Font("Malgun Gothic", 12, FontStyle.Bold); send.BackColor = Color.White; send.ForeColor = Bg; send.FlatStyle = FlatStyle.Flat;
        send.Click += async (_, _) => await Beg();
        info.Font = Small; info.AutoSize = true; info.Location = new Point(16, 214); info.MaximumSize = new Size(520, 0);
        begPanel.Controls.AddRange(new Control[] { begTitle, status, minutesPanel, message, send, info });
        col.Controls.Add(begPanel);

        var buttons = new FlowLayoutPanel { AutoSize = true, Margin = new Padding(0, 20, 0, 0) };
        pinBtn.Text = "🔑 부모님 PIN"; closeBtn.Text = "닫기";
        foreach (var b in new[] { pinBtn, closeBtn })
        {
            b.AutoSize = true; b.Font = Mid; b.FlatStyle = FlatStyle.Flat; b.ForeColor = Color.White; b.Padding = new Padding(10, 4, 10, 4);
            buttons.Controls.Add(b);
        }
        pinBtn.Click += (_, _) => AskPin();
        closeBtn.Click += (_, _) => Hide();
        col.Controls.Add(buttons);
        col.Controls.Add(new Label { AutoSize = true, Font = Small, ForeColor = Color.FromArgb(200, 210, 255), Margin = new Padding(0, 10, 0, 0), Name = "err" });

        Controls.Add(col);
        Resize += (_, _) => col.Location = new Point(Math.Max(0, (ClientSize.Width - col.Width) / 2), Math.Max(0, (ClientSize.Height - col.Height) / 2));
        col.SizeChanged += (_, _) => col.Location = new Point(Math.Max(0, (ClientSize.Width - col.Width) / 2), Math.Max(0, (ClientSize.Height - col.Height) / 2));
        FormClosing += (s, e) => { if (e.CloseReason == CloseReason.UserClosing) { e.Cancel = true; if (!DeviceWide) Hide(); } };
        KeyDown += (_, e) => { if (e.KeyCode == Keys.Escape && !DeviceWide) Hide(); };
        VisibleChanged += (_, _) => { if (!Visible) foreach (var c in covers) c.Hide(); };
        PaintMinutes();
    }

    public void ShowFor(string? exe, Reason r)
    {
        // 허용 앱을 열어 숨긴 직후에는 다시 덮지 않는다 (앱이 뜨는 동안)
        if (r.DeviceWide() && !Visible && (DateTime.Now - hiddenAt).TotalSeconds < 2) return;
        bool changed = target != exe || reason != r;
        target = exe; reason = r;
        if (changed) { info.Text = ""; appsKey = ""; }
        Refresh2();
        var screen = Screen.PrimaryScreen!.Bounds;
        if (DeviceWide)
        {
            Bounds = screen;
            CoverOtherScreens();
        }
        else
        {
            foreach (var c in covers) c.Hide();
            var w = Math.Min(900, screen.Width); var h = Math.Min(760, screen.Height);
            Bounds = new Rectangle(screen.Left + (screen.Width - w) / 2, screen.Top + (screen.Height - h) / 2, w, h);
        }
        if (!Visible) Show();
        TopMost = true;
        Activate();
        Native.SetForegroundWindow(Handle);
    }

    void CoverOtherScreens()
    {
        foreach (var c in covers) c.Dispose();
        covers.Clear();
        foreach (var s in Screen.AllScreens.Where(s => !s.Primary))
        {
            var f = new Form
            {
                FormBorderStyle = FormBorderStyle.None, BackColor = Bg, ShowInTaskbar = false, TopMost = true,
                StartPosition = FormStartPosition.Manual, Bounds = s.Bounds,
            };
            f.Show();
            covers.Add(f);
        }
    }

    public void HideForAllowedApp()
    {
        var fg = guard.Foreground;
        if (fg == null) return;
        if (guard.Evaluate(fg.Exe).Allowed && fg.Exe != Tracker.Desktop && !Tracker.System.Contains(fg.Exe))
        {
            hiddenAt = DateTime.Now;
            Hide();
        }
    }

    /// <summary>상태를 다시 그린다 (부모가 승인하면 자동으로 닫힘)</summary>
    public void Refresh2()
    {
        var s = guard.State;
        bool begOnly = reason == Reason.None;
        if (!begOnly)
        {
            var d = target == null ? new Decision(true, Reason.None) : guard.Evaluate(target);
            if (d.Allowed)
            {
                Hide();
                // 이 앱만 막혔다가 허락받았으면 다시 열어 준다
                if (!reason.DeviceWide() && target != null && guard.Tracker.Paths.ContainsKey(target)) Launch(target);
                reason = Reason.None;
                return;
            }
            if (d.Reason != reason) reason = d.Reason;
        }
        var label = target != null ? guard.Tracker.Label(target) : "";
        int extra = s != null && s.Grants.Date == Config.Today() ? s.Grants.ExtraMinutes : 0;
        long used = guard.CountedSeconds();
        (string e, string t, string dt) = reason switch
        {
            Reason.Locked => ("🔒", "부모님이 잠가 두었어요", "필요하면 부모님께 조르기를 보내 보세요"),
            Reason.Whitelist => ("✅", "지금은 허용된 프로그램만 쓸 수 있어요", "아래 프로그램은 바로 쓸 수 있어요"),
            Reason.Schedule => ("🌙", "지금은 쉬는 시간이에요", "사용 가능 시간: " + (s != null ? Rules.ScheduleText(s.Policy.Schedule) : "")),
            Reason.DailyLimit => ("⏰", "오늘 쓸 수 있는 시간을 다 썼어요", $"오늘 {Fmt(used)} 사용 / {(s?.Policy.DailyLimitMinutes ?? 0) + extra}분"),
            Reason.AppLimit => ("⏳", $"{label} 오늘 시간이 끝났어요", $"하루 {(s != null && target != null && s.Policy.AppLimits.TryGetValue(target, out var l) ? l : 0)}분까지 쓸 수 있어요"),
            Reason.BlockedApp => ("🚫", $"{label} 은(는) 쓸 수 없는 프로그램이에요", "꼭 필요하면 부모님께 조르기를 보내 보세요"),
            _ => ("🙏", "부모님께 조르기", s?.Policy.DailyLimitMinutes is int lim ? $"오늘 {Fmt(used)} 사용 / {lim + extra}분" : ""),
        };
        emoji.Text = e; title.Text = t; detail.Text = dt;
        closeBtn.Visible = !DeviceWide;

        string kind = BegKind();
        begTitle.Text = kind switch { "app" => $"🙏 {label} 조금만 더 쓰게 해 주세요", "unlock" => "🙏 잠금을 풀어 주세요", _ => "🙏 시간을 더 주세요" };
        var latest = s?.Requests.FirstOrDefault();
        bool pending = latest?.Status == "pending";
        status.Text = latest != null && PolicyState.NowMs() - latest.CreatedAt < 3 * 3600_000
            ? latest.Status switch
            {
                "pending" => $"⏳ 부모님 답을 기다리는 중 ({latest.Minutes}분)",
                "approved" => $"🎉 {latest.DecidedMinutes}분 허락 받았어요",
                "denied" => "🙅 이번에는 안 된대요",
                _ => "⌛ 시간이 지나 만료됐어요",
            } + (string.IsNullOrWhiteSpace(latest.Note) ? "" : $"  💬 {latest.Note}")
            : "";
        send.Enabled = !sending && !pending && Config.Paired;
        send.Text = sending ? "보내는 중…" : "부모님께 조르기";
        begPanel.Visible = s != null;
        if (Controls[0].Controls["err"] is Label err) err.Text = guard.SyncError ?? "";
        RefreshApps(s);
    }

    string BegKind() => reason switch
    {
        Reason.AppLimit or Reason.BlockedApp => "app",
        Reason.Locked or Reason.Whitelist or Reason.Schedule => "unlock",
        _ => "extra",
    };

    void RefreshApps(PolicyState? s)
    {
        var now = PolicyState.NowMs() + (s?.ServerTimeOffset ?? 0);
        var apps = (s?.Policy.AllowedApps ?? new HashSet<string>())
            .Concat(s?.Grants.AppUnlocks.Where(kv => kv.Value > now).Select(kv => kv.Key) ?? [])
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .Where(a => a != target)
            .OrderBy(a => a).ToList();
        var key = string.Join("|", apps);
        if (key == appsKey) return;
        appsKey = key;
        appsPanel.Controls.Clear();
        foreach (var exe in apps)
        {
            var b = new Button
            {
                Text = guard.Tracker.Label(exe), AutoSize = true, Font = Mid, FlatStyle = FlatStyle.Flat,
                ForeColor = Color.White, Padding = new Padding(8, 4, 8, 4), Margin = new Padding(4),
            };
            b.Click += (_, _) => Launch(exe);
            appsPanel.Controls.Add(b);
        }
        appsTitle.Visible = appsPanel.Visible = apps.Count > 0;
    }

    void Launch(string exe)
    {
        try
        {
            var path = guard.Tracker.Paths.TryGetValue(exe, out var p) ? p : exe;
            Process.Start(new ProcessStartInfo(path) { UseShellExecute = true });
            hiddenAt = DateTime.Now;
            Hide();
        }
        catch (Exception ex)
        {
            info.Text = $"{exe} 을(를) 열 수 없어요: {ex.Message}";
        }
    }

    void PaintMinutes()
    {
        foreach (Button b in minutesPanel.Controls)
        {
            bool on = (int)b.Tag! == minutes;
            b.BackColor = on ? Color.White : Color.Transparent;
            b.ForeColor = on ? Bg : Color.White;
        }
    }

    async Task Beg()
    {
        sending = true; info.Text = ""; Refresh2();
        try
        {
            string kind = BegKind();
            string? app = kind == "app" ? target : null;
            var r = await Api.Request(kind, minutes, app, app != null ? guard.Tracker.Label(app) : null, message.Text.Trim());
            var sms = r["sms"]?.GetValue<string>() ?? "";
            info.Text = sms == "sent" ? "부모님께 문자를 보냈어요! 답을 기다려 주세요"
                : sms.StartsWith("failed") ? "요청은 올라갔지만 문자는 실패했어요. 부모님께 웹사이트를 확인해 달라고 하세요"
                : "부모님 웹사이트에 요청을 올렸어요. 부모님께 확인해 달라고 하세요";
            message.Text = "";
            guard.SyncSoon();
        }
        catch (Exception ex) { info.Text = ex.Message; }
        finally { sending = false; Refresh2(); }
    }

    void AskPin()
    {
        TopMost = false;
        using var f = new PinForm("부모님 PIN (15분 동안 제한 멈춤)");
        if (f.ShowDialog(this) == DialogResult.OK && Config.CheckPin(f.Pin, guard.State))
        {
            guard.EnterAdminMode(15);
            Hide();
        }
        else if (f.DialogResult == DialogResult.OK) MessageBox.Show(this, "PIN 이 맞지 않아요", "키즈락");
        TopMost = true;
    }

    static string Fmt(long sec)
    {
        var m = sec / 60;
        return m >= 60 ? $"{m / 60}시간" + (m % 60 > 0 ? $" {m % 60}분" : "") : $"{m}분";
    }

    protected override CreateParams CreateParams
    {
        get
        {
            var cp = base.CreateParams;
            cp.ExStyle |= 0x80; // WS_EX_TOOLWINDOW: Alt+Tab 목록에서 숨김
            return cp;
        }
    }
}
