using System.Diagnostics;

namespace KidsLock;

/// <summary>앞에 있는 프로그램의 사용 시간을 1초 단위로 센다 (입력이 5분 넘게 없으면 안 셈, 전체 화면 동영상은 셈)</summary>
public class Tracker
{
    public string Day { get; private set; } = Config.Today();
    public Dictionary<string, long> Usage { get; private set; }               // exe → 초
    public readonly Dictionary<string, string> Labels = new(StringComparer.OrdinalIgnoreCase);
    public readonly Dictionary<string, string> Paths = new(StringComparer.OrdinalIgnoreCase);
    DateTime lastSave = DateTime.Now;
    DateTime lastTick = DateTime.Now;

    /// <summary>시스템 프로그램: 사용 시간에 안 세고, 차단하지도 않음 (explorer 는 '바탕 화면'으로 따로 처리)</summary>
    public static readonly HashSet<string> System = new(StringComparer.OrdinalIgnoreCase)
    {
        "kidslock.exe", "lockapp.exe", "logonui.exe", "shellexperiencehost.exe", "startmenuexperiencehost.exe",
        "searchhost.exe", "searchapp.exe", "searchui.exe", "textinputhost.exe", "applicationframehost.exe",
        "dwm.exe", "csrss.exe", "winlogon.exe", "consent.exe", "sihost.exe", "ctfmon.exe", "shellhost.exe",
        "credentialuibroker.exe", "systemsettingsbroker.exe", "pickerhost.exe", "openwith.exe", "rundll32.exe",
        "werfault.exe", "osk.exe", "magnify.exe", "narrator.exe",
    };
    public const string Desktop = "explorer.exe";

    public Tracker()
    {
        Usage = Config.LoadUsage(Day);
    }

    /// <summary>서버에 기록된 오늘 사용량과 합친다 (로컬 기록이 지워졌을 때 대비)</summary>
    public void MergeServer(Dictionary<string, long> server, string serverDay)
    {
        if (serverDay != Day) return;
        foreach (var (app, sec) in server)
            if (!Usage.TryGetValue(app, out var mine) || mine < sec) Usage[app] = sec;
    }

    public void Tick(ForegroundApp? fg)
    {
        var now = DateTime.Now;
        var elapsed = (long)Math.Round((now - lastTick).TotalSeconds);
        lastTick = now;
        if (Config.Today() != Day)
        {
            Config.SaveUsage(Day, Usage);
            Day = Config.Today();
            Usage = new(StringComparer.OrdinalIgnoreCase);
        }
        if (fg == null || elapsed <= 0 || elapsed > 5) return;      // 절전에서 깨어난 경우 등은 세지 않음
        Remember(fg);
        if (System.Contains(fg.Exe) || fg.Exe == Desktop) return;
        if (Native.IdleTime() > TimeSpan.FromMinutes(5) && !fg.FullScreen) return;
        Usage[fg.Exe] = (Usage.TryGetValue(fg.Exe, out var s) ? s : 0) + elapsed;
        if ((now - lastSave).TotalSeconds > 30) { Config.SaveUsage(Day, Usage); lastSave = now; }
    }

    public void Save() => Config.SaveUsage(Day, Usage);

    void Remember(ForegroundApp fg)
    {
        if (fg.Path != null) Paths[fg.Exe] = fg.Path;
        if (!Labels.ContainsKey(fg.Exe)) Labels[fg.Exe] = LabelOf(fg.Path) ?? fg.Exe;
    }

    public string Label(string exe) => Labels.TryGetValue(exe, out var l) ? l : exe;

    public static string? LabelOf(string? path)
    {
        if (path == null) return null;
        try
        {
            var v = FileVersionInfo.GetVersionInfo(path);
            var name = string.IsNullOrWhiteSpace(v.FileDescription) ? v.ProductName : v.FileDescription;
            return string.IsNullOrWhiteSpace(name) ? null : name.Trim();
        }
        catch { return null; }
    }

    /// <summary>창이 있는 실행 중 프로그램 (부모가 웹에서 허용/차단할 앱을 고를 수 있게 보고)</summary>
    public IEnumerable<(string Exe, string Label)> WindowedApps()
    {
        foreach (var p in Process.GetProcesses())
        {
            string? exe = null, label = null;
            try
            {
                if (p.MainWindowHandle == IntPtr.Zero || p.SessionId != Process.GetCurrentProcess().SessionId) continue;
                var path = Native.ProcessPath((uint)p.Id);
                exe = (path != null ? Path.GetFileName(path) : p.ProcessName + ".exe").ToLowerInvariant();
                if (System.Contains(exe) || exe == Desktop) continue;
                if (path != null) Paths[exe] = path;
                label = Labels.TryGetValue(exe, out var l) ? l : (LabelOf(path) ?? exe);
                Labels[exe] = label;
            }
            catch { continue; }
            finally { p.Dispose(); }
            yield return (exe!, label!);
        }
    }

    /// <summary>이 이름의 프로그램을 모두 닫는다 (먼저 창 닫기, 안 되면 강제 종료)</summary>
    public static void Close(string exe)
    {
        var name = Path.GetFileNameWithoutExtension(exe);
        foreach (var p in Process.GetProcessesByName(name))
        {
            try
            {
                if (p.SessionId != Process.GetCurrentProcess().SessionId) continue;
                if (!p.CloseMainWindow() || !p.WaitForExit(1500)) p.Kill(entireProcessTree: true);
            }
            catch { }
            finally { p.Dispose(); }
        }
    }
}
