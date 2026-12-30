using System.Text.Json.Nodes;

namespace KidsLock;

/// <summary>트레이에 상주하며 1초마다 앞 프로그램을 판정하고, 30초마다 규칙을 받고, 1분마다 사용량을 보고한다</summary>
public class Guard : ApplicationContext
{
    public static Guard Instance { get; private set; } = null!;
    public PolicyState? State { get; private set; }
    public string? SyncError { get; private set; }
    public readonly Tracker Tracker = new();
    public ForegroundApp? Foreground { get; private set; }
    public Decision Decision { get; private set; } = new(true, Reason.None);

    readonly NotifyIcon tray;
    readonly System.Windows.Forms.Timer timer = new() { Interval = 1000 };
    LockForm? lockForm;
    DateTime lastSync = DateTime.MinValue, lastReport = DateTime.MinValue, lastApps = DateTime.MinValue;
    string lastPastReport = "";   // 지난 7일 기록을 보낸 날
    bool syncing, reporting;
    readonly Dictionary<long, string> knownStatus = new();
    public event Action? Changed;
    readonly Dictionary<string, DateTime> tempAllowed = new(StringComparer.OrdinalIgnoreCase);
    DateTime nextUpdateCheck = DateTime.Now.AddSeconds(20);

    /// <summary>스토어 업데이트처럼 잠시 필요한 프로그램(브라우저)을 허용</summary>
    public void AllowTemporarily(string exe, TimeSpan time) => tempAllowed[exe] = DateTime.Now + time;

    public Guard()
    {
        Instance = this;
        State = Config.LoadPolicy();
        tray = new NotifyIcon
        {
            Icon = AppIcon.Get(),
            Text = "키즈락",
            Visible = true,
            ContextMenuStrip = new ContextMenuStrip(),
        };
        tray.ContextMenuStrip.Items.Add("🙏 부모님께 조르기", null, (_, _) => ShowBeg());
        tray.ContextMenuStrip.Items.Add("키즈락 열기", null, (_, _) => SetupForm.ShowSingle());
        tray.ContextMenuStrip.Items.Add("업데이트 확인", null, async (_, _) => await StoreUpdate.Prompt(null, force: true));
        tray.DoubleClick += (_, _) => SetupForm.ShowSingle();
        timer.Tick += (_, _) => Tick();
        timer.Start();
        if (!Config.Paired) SetupForm.ShowSingle();
        SyncSoon();
    }

    public void SyncSoon() => lastSync = DateTime.MinValue;

    long Now => PolicyState.NowMs() + (State?.ServerTimeOffset ?? 0);
    public bool AdminMode => Config.AdminUntil > PolicyState.NowMs();

    /// <summary>하루 제한에 세는 시간: 항상 허용 앱·시스템 프로그램은 뺌</summary>
    public long CountedSeconds() => Tracker.Usage
        .Where(kv => !Tracker.System.Contains(kv.Key) && kv.Key != Tracker.Desktop && !(State?.Policy.AllowedApps.Contains(kv.Key) ?? false))
        .Sum(kv => kv.Value);

    public Decision Evaluate(string? exe)
    {
        if (exe == null || !Config.Paired || AdminMode || State == null) return new(true, Reason.None);
        if (Tracker.System.Contains(exe)) return new(true, Reason.None);
        if (tempAllowed.TryGetValue(exe, out var tu) && tu > DateTime.Now) return new(true, Reason.None);
        var local = DateTime.Now;
        if (exe == Tracker.Desktop)
        {
            var r = Rules.DeviceReason(State, CountedSeconds(), Now, Config.Today(), local);
            // '허용 앱만'에서는 바탕 화면·시작 메뉴를 열어 둬야 허용된 앱을 실행할 수 있다
            return new(r == Reason.None || r == Reason.Whitelist, r == Reason.Whitelist ? Reason.None : r);
        }
        return Rules.Check(exe, State, Tracker.Usage.TryGetValue(exe, out var s) ? s : 0, CountedSeconds(), Now, Config.Today(), local);
    }

    void Tick()
    {
        var fg = Native.Foreground();
        Tracker.Tick(fg);
        Foreground = fg;

        if (Config.Paired)
        {
            bool pending = State?.Requests.Any(r => r.Status == "pending") == true;
            if ((DateTime.Now - lastSync).TotalSeconds > (pending ? 5 : 30)) _ = Sync();
            if ((DateTime.Now - lastReport).TotalSeconds > 60) _ = Report();
        }

        // 스토어 새 버전 확인 (StoreUpdate 가 12시간에 한 번만 실제로 묻는다). 잠금 화면이 떠 있을 때는 미룸
        if (DateTime.Now > nextUpdateCheck && lockForm is not { Visible: true })
        {
            nextUpdateCheck = DateTime.Now.AddHours(1);
            _ = StoreUpdate.Prompt();
        }

        // 잠금 화면 자체가 앞에 있으면 판정은 잠금 화면이 맡는다
        if (fg != null && fg.Pid == Environment.ProcessId) { UpdateLock(); Changed?.Invoke(); return; }
        Decision = Evaluate(fg?.Exe);
        if (!Decision.Allowed && fg != null)
        {
            if (Decision.Reason.DeviceWide()) ShowLock(fg.Exe, Decision.Reason);
            else
            {
                // 이 앱만 막힘: 프로그램을 닫고 안내 화면
                var exe = fg.Exe;
                Task.Run(() => Tracker.Close(exe));
                ShowLock(exe, Decision.Reason);
            }
        }
        else if (fg != null && lockForm is { Visible: true } && lockForm.DeviceWide)
        {
            // 기기 전체 잠금 중 허용 앱을 쓰는 동안은 잠금 화면을 잠시 숨긴다
            lockForm.HideForAllowedApp();
        }
        UpdateLock();
        UpdateTray();
        Changed?.Invoke();
    }

    void UpdateLock()
    {
        if (lockForm is { IsDisposed: false, Visible: true }) lockForm.Refresh2();
        bool lockedHard = lockForm is { IsDisposed: false, Visible: true, DeviceWide: true };
        Native.BlockShortcuts(lockedHard);
        Native.DisableTaskManager(Config.Paired && !AdminMode);
    }

    public void ShowLock(string? exe, Reason reason)
    {
        if (lockForm == null || lockForm.IsDisposed) lockForm = new LockForm(this);
        lockForm.ShowFor(exe, reason);
    }

    public void ShowBeg() => ShowLock(null, Reason.None);

    public async Task Sync()
    {
        if (syncing || !Config.Paired) return;
        syncing = true;
        lastSync = DateTime.Now;
        try
        {
            var json = await Api.Policy();
            var s = PolicyState.Parse(json);
            Config.SavePolicy(json.ToJsonString());
            Tracker.MergeServer(s.UsageToday, s.Grants.Date);
            NotifyDecisions(s);
            State = s;
            SyncError = null;
        }
        catch (ApiException e) when (e.Status == 401)
        {
            // 부모가 웹에서 기기를 삭제함 → 연결 해제
            Config.Unpair();
            State = null;
            SyncError = e.Message;
            Native.DisableTaskManager(false);
            SetupForm.ShowSingle();
        }
        catch (Exception)
        {
            SyncError = "서버에 연결할 수 없어요 (마지막 규칙으로 동작 중)";
        }
        finally { syncing = false; }
        Changed?.Invoke();
    }

    void NotifyDecisions(PolicyState s)
    {
        foreach (var r in s.Requests)
        {
            if (knownStatus.TryGetValue(r.Id, out var before) && before == "pending" && r.Status != "pending")
            {
                var text = r.Status == "approved" ? $"부모님이 {r.DecidedMinutes}분 허락했어요! 🎉" : "부모님이 이번에는 안 된대요";
                tray.ShowBalloonTip(5000, "키즈락", text + (string.IsNullOrWhiteSpace(r.Note) ? "" : $"\n💬 {r.Note}"), ToolTipIcon.Info);
            }
            knownStatus[r.Id] = r.Status;
        }
    }

    async Task Report()
    {
        if (reporting) return;
        reporting = true;
        lastReport = DateTime.Now;
        try
        {
            Tracker.Save();
            var usage = new JsonArray();
            foreach (var (exe, sec) in Tracker.Usage.Where(kv => kv.Value > 0 && !Tracker.System.Contains(kv.Key)))
                usage.Add(new JsonObject { ["app"] = exe, ["label"] = Tracker.Label(exe), ["seconds"] = sec });
            var body = new JsonObject
            {
                ["date"] = Tracker.Day,
                ["usage"] = usage,
                ["status"] = new JsonObject
                {
                    ["currentApp"] = Foreground?.Exe,
                    ["currentLabel"] = Foreground != null ? Tracker.Label(Foreground.Exe) : null,
                    ["blocked"] = !Decision.Allowed || lockForm is { Visible: true },
                    ["reason"] = Decision.Reason.ToString(),
                    ["countedSeconds"] = CountedSeconds(),
                    ["adminMode"] = AdminMode,
                    ["protectionOff"] = false,
                    ["appVersion"] = Application.ProductVersion.Split('+')[0],
                    ["model"] = Environment.MachineName,
                    ["user"] = Environment.UserName,
                },
            };
            if ((DateTime.Now - lastApps).TotalMinutes > 30)
            {
                var apps = new JsonArray();
                foreach (var (exe, label) in Tracker.WindowedApps().DistinctBy(a => a.Exe)) apps.Add(new JsonObject { ["app"] = exe, ["label"] = label });
                foreach (var exe in Tracker.Usage.Keys) apps.Add(new JsonObject { ["app"] = exe, ["label"] = Tracker.Label(exe) });
                body["apps"] = apps;
                lastApps = DateTime.Now;
            }
            // 지난 7일 기록은 하루 한 번 (자정 직전 몫, 인터넷이 끊겼던 날을 채운다. 서버가 큰 값으로 합친다)
            var today = Tracker.Day;
            if (lastPastReport != today)
            {
                var past = new JsonArray();
                var day0 = DateTime.ParseExact(today, "yyyy-MM-dd", System.Globalization.CultureInfo.InvariantCulture);
                for (int i = 1; i <= 7; i++)
                {
                    var day = day0.AddDays(-i).ToString("yyyy-MM-dd");
                    var list = new JsonArray();
                    foreach (var (exe, sec) in Config.LoadUsage(day).Where(kv => kv.Value > 0 && !Tracker.System.Contains(kv.Key)))
                        list.Add(new JsonObject { ["app"] = exe, ["label"] = Tracker.Label(exe), ["seconds"] = sec });
                    if (list.Count > 0) past.Add(new JsonObject { ["date"] = day, ["usage"] = list });
                }
                body["past"] = past;
            }
            await Api.Report(body);
            if (body.ContainsKey("past")) lastPastReport = today;
        }
        catch { }
        finally { reporting = false; }
    }

    void UpdateTray()
    {
        string text;
        if (!Config.Paired) text = "연결 안 됨";
        else if (AdminMode) text = "관리 모드 (제한 멈춤)";
        else if (State == null) text = "규칙을 받는 중";
        else if (State.Grants.UnlockUntil > Now) text = "잠금 해제 중";
        else if (State.Policy.Mode == "locked") text = "잠금";
        else if (State.Policy.Mode == "whitelist") text = "허용 앱만";
        else if (State.Policy.DailyLimitMinutes is int lim)
        {
            int extra = State.Grants.Date == Config.Today() ? State.Grants.ExtraMinutes : 0;
            text = $"오늘 {CountedSeconds() / 60}분 / {lim + extra}분";
        }
        else text = $"오늘 {CountedSeconds() / 60}분";
        tray.Text = ("키즈락 · " + text)[..Math.Min(63, ("키즈락 · " + text).Length)];
    }

    public void EnterAdminMode(int minutes)
    {
        Config.AdminUntil = PolicyState.NowMs() + minutes * 60_000L;
        lockForm?.Hide();
        UpdateLock();
    }

    protected override void ExitThreadCore()
    {
        Tracker.Save();
        Native.BlockShortcuts(false);
        tray.Visible = false;
        base.ExitThreadCore();
    }
}

static class AppIcon
{
    static Icon? icon;
    public static Icon Get()
    {
        if (icon != null) return icon;
        using var s = typeof(AppIcon).Assembly.GetManifestResourceStream("KidsLock.kidslock.ico");
        icon = s != null ? new Icon(s) : SystemIcons.Shield;
        return icon;
    }
}
