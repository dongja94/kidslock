using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace KidsLock;

/// <summary>
/// 저장 위치
///  - 연결 정보(서버, 토큰): %ProgramData%\KidsLock\device.json — 관리자 권한으로 설정하면 아이 계정은 읽기만 가능
///    (관리자 권한이 없으면 %LocalAppData%\KidsLock\device.json)
///  - 규칙 캐시·사용 기록: %LocalAppData%\KidsLock\
/// </summary>
public static class Config
{
    public const string DefaultServer = "https://kidslock.begentgroup.com";
    static readonly string MachineDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "KidsLock");
    public static readonly string UserDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "KidsLock");

    public static string Server { get; private set; } = DefaultServer;
    public static string? Token { get; private set; }
    public static string DeviceName { get; private set; } = "";
    public static bool Paired => Token != null;
    /// <summary>부모 PIN 으로 연 관리 모드 (메모리에만 보관: 파일을 고쳐서 켤 수 없게)</summary>
    public static long AdminUntil;

    public static bool IsAdministrator()
    {
        using var id = WindowsIdentity.GetCurrent();
        return new WindowsPrincipal(id).IsInRole(WindowsBuiltInRole.Administrator);
    }

    public static void Load()
    {
        Directory.CreateDirectory(UserDir);
        foreach (var dir in new[] { MachineDir, UserDir })
        {
            var f = Path.Combine(dir, "device.json");
            if (!File.Exists(f)) continue;
            try
            {
                var j = JsonNode.Parse(File.ReadAllText(f))!;
                Server = j["server"]?.GetValue<string>() ?? DefaultServer;
                Token = j["token"]?.GetValue<string>();
                DeviceName = j["name"]?.GetValue<string>() ?? "";
                if (Token != null) return;
            }
            catch { /* 손상된 파일은 무시 */ }
        }
    }

    public static string SaveDevice(string server, string token, string name)
    {
        Server = server.TrimEnd('/'); Token = token; DeviceName = name;
        var json = new JsonObject { ["server"] = Server, ["token"] = token, ["name"] = name }.ToJsonString();
        if (IsAdministrator())
        {
            Directory.CreateDirectory(MachineDir);
            var f = Path.Combine(MachineDir, "device.json");
            File.WriteAllText(f, json);
            // 관리자·SYSTEM 만 쓰기, 일반 사용자(아이)는 읽기만
            var sec = new FileSecurity();
            sec.SetAccessRuleProtection(true, false);
            sec.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null), FileSystemRights.FullControl, AccessControlType.Allow));
            sec.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null), FileSystemRights.FullControl, AccessControlType.Allow));
            sec.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.BuiltinUsersSid, null), FileSystemRights.Read, AccessControlType.Allow));
            new FileInfo(f).SetAccessControl(sec);
            TryDelete(Path.Combine(UserDir, "device.json"));
            return "machine";
        }
        File.WriteAllText(Path.Combine(UserDir, "device.json"), json);
        return "user";
    }

    public static void Unpair()
    {
        Token = null;
        TryDelete(Path.Combine(MachineDir, "device.json"));
        TryDelete(Path.Combine(UserDir, "device.json"));
        TryDelete(PolicyFile);
    }

    static void TryDelete(string f) { try { if (File.Exists(f)) File.Delete(f); } catch { } }

    // ---------- 규칙 캐시 ----------
    static string PolicyFile => Path.Combine(UserDir, "policy.json");
    public static void SavePolicy(string json) { try { File.WriteAllText(PolicyFile, json); } catch { } }
    public static PolicyState? LoadPolicy()
    {
        try { return File.Exists(PolicyFile) ? PolicyState.Parse(JsonNode.Parse(File.ReadAllText(PolicyFile))!) : null; }
        catch { return null; }
    }

    // ---------- 사용 기록 (하루 단위 파일) ----------
    public static string Today() => DateTime.Now.ToString("yyyy-MM-dd");
    static string UsageFile(string day) => Path.Combine(UserDir, $"usage-{day}.json");

    public static Dictionary<string, long> LoadUsage(string day)
    {
        try
        {
            var f = UsageFile(day);
            if (File.Exists(f)) return JsonSerializer.Deserialize<Dictionary<string, long>>(File.ReadAllText(f))
                ?.ToDictionary(k => k.Key, v => v.Value, StringComparer.OrdinalIgnoreCase) ?? new(StringComparer.OrdinalIgnoreCase);
        }
        catch { }
        return new(StringComparer.OrdinalIgnoreCase);
    }

    public static void SaveUsage(string day, Dictionary<string, long> usage)
    {
        try
        {
            File.WriteAllText(UsageFile(day), JsonSerializer.Serialize(usage));
            // 9일 지난 기록 정리 (지난 7일은 서버에 다시 보낸다)
            foreach (var f in Directory.GetFiles(UserDir, "usage-*.json"))
                if (File.GetLastWriteTime(f) < DateTime.Now.AddDays(-9)) File.Delete(f);
        }
        catch { }
    }

    // ---------- 부모 PIN ----------
    public static bool CheckPin(string pin, PolicyState? s)
    {
        if (s == null || string.IsNullOrEmpty(s.PinHash)) return pin == "0000";   // 부모가 PIN 을 아직 안 정했을 때
        var hash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(s.PinSalt + pin))).ToLowerInvariant();
        return CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(hash), Encoding.ASCII.GetBytes(s.PinHash));
    }
}
