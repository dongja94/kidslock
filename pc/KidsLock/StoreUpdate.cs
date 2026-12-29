using System.Diagnostics;
using System.Text.Json.Nodes;
using Microsoft.Win32;

namespace KidsLock;

/// <summary>Begent Store 업데이트 확인 (https://store.begentgroup.com/docs/update-api)</summary>
public static class StoreUpdate
{
    const string Store = "https://store.begentgroup.com";
    public const string Slug = "app-d1ec9f";
    public record Latest(string Version, string Notes, string PageUrl);

    public static string CurrentVersion => Application.ProductVersion.Split('+')[0];
    static readonly HttpClient Http = new() { Timeout = TimeSpan.FromSeconds(5) };
    static string StateFile => Path.Combine(Config.UserDir, "update.json");

    /// <summary>새 버전이 있으면 돌려준다. 12시간에 한 번, '나중에' 누른 버전은 다시 알리지 않는다. 실패는 무시.</summary>
    public static async Task<Latest?> Check(bool force = false)
    {
        var state = LoadState();
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        if (!force && now - (state["checkedAt"]?.GetValue<long>() ?? 0) < 12 * 3600_000L) return null;
        try
        {
            var json = JsonNode.Parse(await Http.GetStringAsync(
                $"{Store}/api/v1/apps/{Slug}/version?platform=windows&current={Uri.EscapeDataString(CurrentVersion)}"))!;
            state["checkedAt"] = now;
            SaveState(state);
            if (json["update_available"]?.GetValue<bool>() != true) return null;
            var latest = json["latest"]!;
            var version = latest["version"]!.GetValue<string>();
            if (!force && state["skipped"]?.GetValue<string>() == version) return null;
            return new Latest(version, latest["notes"]?.GetValue<string>() ?? "", latest["page_url"]?.GetValue<string>() ?? $"{Store}/app/{Slug}");
        }
        catch { return null; }
    }

    public static void Skip(string version)
    {
        var state = LoadState();
        state["skipped"] = version;
        SaveState(state);
    }

    /// <summary>기본 브라우저로 스토어 페이지를 연다. 브라우저가 규칙에 막혀 있어도 10분 동안은 쓸 수 있게 한다.</summary>
    public static void Open(string pageUrl)
    {
        var browser = DefaultBrowserExe();
        if (browser != null) Guard.Instance.AllowTemporarily(browser, TimeSpan.FromMinutes(10));
        try { Process.Start(new ProcessStartInfo(pageUrl) { UseShellExecute = true }); } catch { }
    }

    /// <summary>시작 후와 12시간마다 확인해서, 새 버전이 있으면 묻는다</summary>
    public static async Task Prompt(IWin32Window? owner = null, bool force = false)
    {
        var u = await Check(force);
        if (u == null)
        {
            if (force) MessageBox.Show(owner, $"최신 버전이에요 (v{CurrentVersion})", "키즈락");
            return;
        }
        var r = MessageBox.Show(owner,
            $"키즈락 새 버전 {u.Version} 이 나왔어요. (지금 v{CurrentVersion})\n\n" +
            (string.IsNullOrWhiteSpace(u.Notes) ? "" : u.Notes + "\n\n") +
            "스토어에서 받아 설치할까요? (부모님 계정으로 설치해 주세요)",
            "키즈락 업데이트", MessageBoxButtons.YesNo, MessageBoxIcon.Information);
        if (r == DialogResult.Yes) Open(u.PageUrl);
        else Skip(u.Version);
    }

    static string? DefaultBrowserExe()
    {
        try
        {
            using var choice = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice");
            var progId = choice?.GetValue("ProgId") as string;
            if (progId == null) return null;
            using var cmd = Registry.ClassesRoot.OpenSubKey($@"{progId}\shell\open\command");
            var line = cmd?.GetValue(null) as string;
            if (string.IsNullOrWhiteSpace(line)) return null;
            var path = line.StartsWith('"') ? line[1..line.IndexOf('"', 1)] : line.Split(' ')[0];
            return Path.GetFileName(path).ToLowerInvariant();
        }
        catch { return null; }
    }

    static JsonObject LoadState()
    {
        try { return File.Exists(StateFile) ? JsonNode.Parse(File.ReadAllText(StateFile)) as JsonObject ?? new() : new(); }
        catch { return new(); }
    }

    static void SaveState(JsonObject s)
    {
        try { File.WriteAllText(StateFile, s.ToJsonString()); } catch { }
    }
}
