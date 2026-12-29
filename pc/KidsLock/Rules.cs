using System.Text.Json.Nodes;

namespace KidsLock;

public record Window(HashSet<int> Days, int Start, int End);   // 분 단위

public class Policy
{
    public string Mode = "normal";                 // normal | whitelist | locked
    public int? DailyLimitMinutes;
    public List<Window> Schedule = new();
    public HashSet<string> AllowedApps = new(StringComparer.OrdinalIgnoreCase);
    public HashSet<string> BlockedApps = new(StringComparer.OrdinalIgnoreCase);
    public Dictionary<string, int> AppLimits = new(StringComparer.OrdinalIgnoreCase);
}

public class Grants
{
    public string Date = "";
    public int ExtraMinutes;
    public long UnlockUntil;
    public Dictionary<string, long> AppUnlocks = new(StringComparer.OrdinalIgnoreCase);
}

public record RequestInfo(long Id, string Kind, int Minutes, string? App, string? AppLabel, string Status, int? DecidedMinutes, string Note, long CreatedAt);

public class PolicyState
{
    public long Version;
    public string DeviceName = "";
    public Policy Policy = new();
    public Grants Grants = new();
    public string ParentName = "", ParentPhone = "", PinSalt = "", PinHash = "";
    public bool ServerSms;
    public List<RequestInfo> Requests = new();
    public Dictionary<string, long> UsageToday = new(StringComparer.OrdinalIgnoreCase);
    public long ServerTimeOffset;

    public static long NowMs() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    public static PolicyState Parse(JsonNode j)
    {
        var p = j["policy"]!;
        var g = j["grants"]!;
        var parent = j["parent"];
        var s = new PolicyState
        {
            Version = j["version"]?.GetValue<long>() ?? 0,
            DeviceName = j["device"]?["name"]?.GetValue<string>() ?? "",
            ParentName = parent?["name"]?.GetValue<string>() ?? "",
            ParentPhone = parent?["phone"]?.GetValue<string>() ?? "",
            PinSalt = parent?["pinSalt"]?.GetValue<string>() ?? "",
            PinHash = parent?["pinHash"]?.GetValue<string>() ?? "",
            ServerSms = j["serverSms"]?.GetValue<bool>() ?? false,
            ServerTimeOffset = (j["serverTime"]?.GetValue<long>() ?? NowMs()) - NowMs(),
        };
        s.Policy.Mode = p["mode"]?.GetValue<string>() ?? "normal";
        s.Policy.DailyLimitMinutes = p["dailyLimitMinutes"] is JsonValue v ? v.GetValue<int>() : null;
        foreach (var w in p["schedule"]?.AsArray() ?? new JsonArray())
        {
            if (w == null) continue;
            var days = new HashSet<int>((w["days"]?.AsArray() ?? new JsonArray()).Select(d => d!.GetValue<int>()));
            s.Policy.Schedule.Add(new Window(days, Hm(w["start"]?.GetValue<string>() ?? "00:00"), Hm(w["end"]?.GetValue<string>() ?? "24:00")));
        }
        foreach (var a in p["allowedApps"]?.AsArray() ?? new JsonArray()) if (a != null) s.Policy.AllowedApps.Add(a.GetValue<string>());
        foreach (var a in p["blockedApps"]?.AsArray() ?? new JsonArray()) if (a != null) s.Policy.BlockedApps.Add(a.GetValue<string>());
        foreach (var kv in p["appLimits"]?.AsObject() ?? new JsonObject()) if (kv.Value != null) s.Policy.AppLimits[kv.Key] = kv.Value.GetValue<int>();

        s.Grants.Date = g["date"]?.GetValue<string>() ?? "";
        s.Grants.ExtraMinutes = g["extraMinutes"]?.GetValue<int>() ?? 0;
        s.Grants.UnlockUntil = g["unlockUntil"]?.GetValue<long>() ?? 0;
        foreach (var a in g["appUnlocks"]?.AsArray() ?? new JsonArray())
            if (a?["app"] != null) s.Grants.AppUnlocks[a["app"]!.GetValue<string>()] = a["until"]?.GetValue<long>() ?? 0;

        foreach (var r in j["requests"]?.AsArray() ?? new JsonArray())
        {
            if (r == null) continue;
            s.Requests.Add(new RequestInfo(
                r["id"]!.GetValue<long>(), r["kind"]?.GetValue<string>() ?? "", r["minutes"]?.GetValue<int>() ?? 0,
                r["app"]?.GetValue<string>(), r["appLabel"]?.GetValue<string>(), r["status"]?.GetValue<string>() ?? "",
                r["decidedMinutes"] is JsonValue dm ? dm.GetValue<int>() : null, r["note"]?.GetValue<string>() ?? "",
                r["createdAt"]?.GetValue<long>() ?? 0));
        }
        foreach (var u in j["usageToday"]?.AsArray() ?? new JsonArray())
            if (u?["app"] != null) s.UsageToday[u["app"]!.GetValue<string>()] = u["seconds"]?.GetValue<long>() ?? 0;
        return s;
    }

    public static int Hm(string s)
    {
        var parts = s.Split(':');
        int h = parts.Length > 0 && int.TryParse(parts[0], out var a) ? a : 0;
        int m = parts.Length > 1 && int.TryParse(parts[1], out var b) ? b : 0;
        return Math.Clamp(h * 60 + m, 0, 1440);
    }
}

public enum Reason { None, Locked, Whitelist, Schedule, DailyLimit, AppLimit, BlockedApp }

public static class ReasonExt
{
    public static bool DeviceWide(this Reason r) => r is Reason.Locked or Reason.Whitelist or Reason.Schedule or Reason.DailyLimit;
}

public record Decision(bool Allowed, Reason Reason);

/// <summary>규칙 판정 (Android 앱의 Rules.kt 와 같은 규칙)</summary>
public static class Rules
{
    public static Reason DeviceReason(PolicyState s, long countedSeconds, long now, string today, DateTime local)
    {
        if (s.Grants.UnlockUntil > now) return Reason.None;
        if (s.Policy.Mode == "locked") return Reason.Locked;
        if (s.Policy.Mode == "whitelist") return Reason.Whitelist;
        if (!InSchedule(s.Policy.Schedule, local)) return Reason.Schedule;
        if (s.Policy.DailyLimitMinutes is int limit)
        {
            int extra = s.Grants.Date == today ? s.Grants.ExtraMinutes : 0;
            if (countedSeconds >= (limit + extra) * 60L) return Reason.DailyLimit;
        }
        return Reason.None;
    }

    public static Decision Check(string app, PolicyState s, long appSeconds, long countedSeconds, long now, string today, DateTime local)
    {
        bool appUnlocked = s.Grants.AppUnlocks.TryGetValue(app, out var until) && until > now;
        if (s.Policy.BlockedApps.Contains(app) && !appUnlocked) return new(false, Reason.BlockedApp);
        if (s.Grants.UnlockUntil > now || appUnlocked) return new(true, Reason.None);
        if (s.Policy.AllowedApps.Contains(app)) return new(true, Reason.None);
        var dev = DeviceReason(s, countedSeconds, now, today, local);
        if (dev != Reason.None) return new(false, dev);
        if (s.Policy.AppLimits.TryGetValue(app, out var lim) && appSeconds >= lim * 60L) return new(false, Reason.AppLimit);
        return new(true, Reason.None);
    }

    public static bool InSchedule(List<Window> windows, DateTime local)
    {
        if (windows.Count == 0) return true;
        int day = (int)local.DayOfWeek;           // 0=일
        int yesterday = (day + 6) % 7;
        int t = local.Hour * 60 + local.Minute;
        return windows.Any(w => w.Start <= w.End
            ? w.Days.Contains(day) && t >= w.Start && t < w.End
            : (w.Days.Contains(day) && t >= w.Start) || (w.Days.Contains(yesterday) && t < w.End));
    }

    public static string ScheduleText(List<Window> windows) => string.Join(", ", windows.Select(w =>
        (w.Days.Count == 7 ? "매일" : string.Concat(w.Days.OrderBy(d => d).Select(d => "일월화수목금토"[d]))) +
        $" {w.Start / 60:00}:{w.Start % 60:00}~{w.End / 60:00}:{w.End % 60:00}"));
}
