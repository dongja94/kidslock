using System.Diagnostics;
using Microsoft.Win32;

namespace KidsLock;

/// <summary>연결(서버 주소 + 연결 코드)과 상태 보기, 부모 메뉴(PIN 필요)</summary>
public class SetupForm : Form
{
    static SetupForm? current;
    public static void ShowSingle()
    {
        if (current == null || current.IsDisposed) current = new SetupForm();
        current.Show();
        current.Activate();
    }

    readonly TextBox server = new() { Width = 360 }, code = new() { Width = 160, MaxLength = 6 };
    readonly Label stateLabel = new() { AutoSize = true, MaximumSize = new Size(420, 0) };
    readonly Label usageLabel = new() { AutoSize = true, MaximumSize = new Size(420, 0) };
    readonly Button pairBtn = new() { Text = "연결하기", AutoSize = true };
    readonly Panel pairPanel = new() { AutoSize = true }, statusPanel = new() { AutoSize = true };

    public SetupForm()
    {
        Text = "키즈락";
        Icon = AppIcon.Get();
        Font = new Font("Malgun Gothic", 10.5f);
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        AutoSize = true; AutoSizeMode = AutoSizeMode.GrowAndShrink;
        Padding = new Padding(16);

        var root = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, AutoSize = true, WrapContents = false };
        root.Controls.Add(new Label { Text = "🔒 키즈락", Font = new Font("Malgun Gothic", 18, FontStyle.Bold), AutoSize = true });

        // 연결
        var pf = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, AutoSize = true, WrapContents = false };
        pf.Controls.Add(new Label { Text = "부모님이 키즈락 웹사이트에서 '기기 추가 → Windows PC'를 누르면\n6자리 연결 코드가 나와요.", AutoSize = true });
        pf.Controls.Add(new Label { Text = "서버 주소", AutoSize = true, Margin = new Padding(0, 10, 0, 0) });
        server.Text = Config.Server;
        pf.Controls.Add(server);
        pf.Controls.Add(new Label { Text = "연결 코드", AutoSize = true, Margin = new Padding(0, 8, 0, 0) });
        pf.Controls.Add(code);
        if (!Config.IsAdministrator())
            pf.Controls.Add(new Label
            {
                Text = "⚠️ 관리자 권한이 아니에요. 아이가 연결 정보를 지우지 못하게 하려면\n'관리자 권한으로 다시 열기'를 눌러 연결하세요.",
                AutoSize = true, ForeColor = Color.DarkOrange, Margin = new Padding(0, 8, 0, 0),
            });
        var row = new FlowLayoutPanel { AutoSize = true, Margin = new Padding(0, 10, 0, 0) };
        row.Controls.Add(pairBtn);
        if (!Config.IsAdministrator())
        {
            var elevate = new Button { Text = "관리자 권한으로 다시 열기", AutoSize = true };
            elevate.Click += (_, _) => Elevate();
            row.Controls.Add(elevate);
        }
        pf.Controls.Add(row);
        pairPanel.Controls.Add(pf);
        pairBtn.Click += async (_, _) => await Pair();

        // 상태
        var sf = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, AutoSize = true, WrapContents = false };
        sf.Controls.Add(stateLabel);
        sf.Controls.Add(usageLabel);
        var beg = new Button { Text = "🙏 부모님께 조르기", AutoSize = true, Margin = new Padding(0, 10, 0, 0) };
        beg.Click += (_, _) => Guard.Instance.ShowBeg();
        sf.Controls.Add(beg);
        sf.Controls.Add(new Label { Text = "부모님 메뉴 (PIN 필요)", Font = new Font("Malgun Gothic", 10.5f, FontStyle.Bold), AutoSize = true, Margin = new Padding(0, 16, 0, 0) });
        var prow = new FlowLayoutPanel { AutoSize = true };
        var admin = new Button { Text = "관리 모드 (30분)", AutoSize = true };
        admin.Click += (_, _) => { if (AskPin()) Guard.Instance.EnterAdminMode(30); };
        var unpair = new Button { Text = "연결 해제", AutoSize = true, ForeColor = Color.Firebrick };
        unpair.Click += (_, _) =>
        {
            if (!AskPin()) return;
            Config.Unpair();
            Native.DisableTaskManager(false);
            Refresh2();
        };
        var quit = new Button { Text = "키즈락 끄기", AutoSize = true };
        quit.Click += (_, _) =>
        {
            if (!AskPin()) return;
            Native.DisableTaskManager(false);
            Application.Exit();
        };
        prow.Controls.AddRange(new Control[] { admin, unpair, quit });
        sf.Controls.Add(prow);
        statusPanel.Controls.Add(sf);

        root.Controls.Add(pairPanel);
        root.Controls.Add(statusPanel);
        var ver = new LinkLabel { Text = $"키즈락 v{StoreUpdate.CurrentVersion} · 업데이트 확인", AutoSize = true, Margin = new Padding(0, 14, 0, 0) };
        ver.LinkClicked += async (_, _) => await StoreUpdate.Prompt(this, force: true);
        root.Controls.Add(ver);
        Controls.Add(root);

        FormClosing += (_, e) => { if (e.CloseReason == CloseReason.UserClosing) { e.Cancel = true; Hide(); } };
        Guard.Instance.Changed += OnChanged;
        Disposed += (_, _) => Guard.Instance.Changed -= OnChanged;
        Refresh2();
    }

    void OnChanged() { if (Visible) Refresh2(); }

    void Refresh2()
    {
        pairPanel.Visible = !Config.Paired;
        statusPanel.Visible = Config.Paired;
        if (!Config.Paired) return;
        var g = Guard.Instance;
        var s = g.State;
        var now = PolicyState.NowMs() + (s?.ServerTimeOffset ?? 0);
        string state = g.AdminMode ? $"관리 모드: {(Config.AdminUntil - PolicyState.NowMs()) / 60000 + 1}분 동안 제한 멈춤"
            : s == null ? "규칙을 받는 중…"
            : s.Grants.UnlockUntil > now ? "잠금 해제 중"
            : s.Policy.Mode switch { "locked" => "🔒 잠금", "whitelist" => "허용된 프로그램만 사용 가능", _ => "규칙대로 사용 중" };
        stateLabel.Text = $"{(string.IsNullOrEmpty(s?.DeviceName) ? Config.DeviceName : s!.DeviceName)} · {state}" + (g.SyncError != null ? $"\n{g.SyncError}" : "");
        var used = g.CountedSeconds() / 60;
        var top = string.Join("\n", g.Tracker.Usage.Where(kv => !Tracker.System.Contains(kv.Key) && kv.Key != Tracker.Desktop && kv.Value >= 60)
            .OrderByDescending(kv => kv.Value).Take(5).Select(kv => $"  {g.Tracker.Label(kv.Key)}  {kv.Value / 60}분"));
        int extra = s != null && s.Grants.Date == Config.Today() ? s.Grants.ExtraMinutes : 0;
        usageLabel.Text = (s?.Policy.DailyLimitMinutes is int lim ? $"오늘 {used}분 / {lim + extra}분" : $"오늘 {used}분 사용") + (top.Length > 0 ? "\n" + top : "");
    }

    async Task Pair()
    {
        pairBtn.Enabled = false;
        try
        {
            var srv = server.Text.Trim().TrimEnd('/');
            if (!srv.StartsWith("http")) throw new Exception("서버 주소는 https:// 로 시작해야 해요");
            var r = await Api.Pair(srv, code.Text.Trim());
            var where = Config.SaveDevice(srv, r["token"]!.GetValue<string>(), r["name"]?.GetValue<string>() ?? "");
            Autostart.Enable();
            Config.AdminUntil = PolicyState.NowMs() + 10 * 60_000;   // 연결 직후 10분은 설정할 시간
            await Guard.Instance.Sync();
            MessageBox.Show(this, where == "machine"
                ? "연결했어요! 이 PC 를 켜면 키즈락이 자동으로 실행돼요."
                : "연결했어요! (관리자 권한이 아니라서 아이 계정에서 연결 정보를 지울 수 있어요)", "키즈락");
            Refresh2();
            if (Config.IsAdministrator())
            {
                // 관리자 창에서 연결했으면, 아이 계정 권한의 평소 실행으로 바꾼다
                Program.ReleaseMutex();
                Process.Start(new ProcessStartInfo("explorer.exe", $"\"{Environment.ProcessPath}\"") { UseShellExecute = true });
                Application.Exit();
            }
        }
        catch (Exception ex) { MessageBox.Show(this, ex.Message, "키즈락"); }
        finally { pairBtn.Enabled = true; }
    }

    void Elevate()
    {
        try
        {
            Process.Start(new ProcessStartInfo(Environment.ProcessPath!, "--setup") { UseShellExecute = true, Verb = "runas" });
            Program.ReleaseMutex();
            Application.Exit();
        }
        catch { /* 사용자가 취소 */ }
    }

    bool AskPin()
    {
        using var f = new PinForm("부모님 PIN");
        if (f.ShowDialog(this) != DialogResult.OK) return false;
        if (Config.CheckPin(f.Pin, Guard.Instance.State)) return true;
        MessageBox.Show(this, "PIN 이 맞지 않아요", "키즈락");
        return false;
    }
}

public class PinForm : Form
{
    readonly TextBox box = new() { UseSystemPasswordChar = true, Width = 200, MaxLength = 8 };
    public string Pin => box.Text.Trim();

    public PinForm(string title)
    {
        Text = title;
        Font = new Font("Malgun Gothic", 11);
        FormBorderStyle = FormBorderStyle.FixedDialog;
        StartPosition = FormStartPosition.CenterParent;
        MaximizeBox = MinimizeBox = false;
        TopMost = true;
        AutoSize = true; AutoSizeMode = AutoSizeMode.GrowAndShrink;
        Padding = new Padding(14);
        var col = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, AutoSize = true };
        col.Controls.Add(new Label { Text = "부모님 PIN (숫자 4~8자리)", AutoSize = true });
        col.Controls.Add(box);
        var row = new FlowLayoutPanel { AutoSize = true };
        var ok = new Button { Text = "확인", DialogResult = DialogResult.OK, AutoSize = true };
        var cancel = new Button { Text = "취소", DialogResult = DialogResult.Cancel, AutoSize = true };
        row.Controls.AddRange(new Control[] { ok, cancel });
        col.Controls.Add(row);
        Controls.Add(col);
        AcceptButton = ok; CancelButton = cancel;
    }
}

/// <summary>Windows 시작 시 자동 실행 (관리자면 모든 사용자, 아니면 현재 사용자)</summary>
public static class Autostart
{
    const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    public static void Enable()
    {
        var cmd = $"\"{Environment.ProcessPath}\"";
        try
        {
            using var key = (Config.IsAdministrator() ? Registry.LocalMachine : Registry.CurrentUser).CreateSubKey(RunKey);
            key.SetValue("KidsLock", cmd);
        }
        catch { }
    }
}
