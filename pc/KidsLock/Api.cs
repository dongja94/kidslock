using System.Net.Http.Headers;
using System.Text;
using System.Text.Json.Nodes;

namespace KidsLock;

public class ApiException(int status, string message) : Exception(message)
{
    public int Status { get; } = status;
}

/// <summary>서버 API</summary>
public static class Api
{
    static readonly HttpClient Http = new() { Timeout = TimeSpan.FromSeconds(15) };

    public static Task<JsonNode> Pair(string server, string code) =>
        Call(HttpMethod.Post, $"{server.TrimEnd('/')}/api/device/pair", new JsonObject { ["code"] = code, ["platform"] = "windows" }, auth: false);

    public static Task<JsonNode> Policy() => Call(HttpMethod.Get, $"{Config.Server}/api/device/policy");

    public static Task<JsonNode> Report(JsonObject body) => Call(HttpMethod.Post, $"{Config.Server}/api/device/report", body);

    public static Task<JsonNode> Request(string kind, int minutes, string? app, string? appLabel, string message) =>
        Call(HttpMethod.Post, $"{Config.Server}/api/device/requests", new JsonObject
        {
            ["kind"] = kind, ["minutes"] = minutes, ["app"] = app, ["appLabel"] = appLabel, ["message"] = message,
        });

    static async Task<JsonNode> Call(HttpMethod method, string url, JsonNode? body = null, bool auth = true)
    {
        using var req = new HttpRequestMessage(method, url);
        if (auth && Config.Token != null) req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", Config.Token);
        if (body != null) req.Content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json");
        using var res = await Http.SendAsync(req);
        var text = await res.Content.ReadAsStringAsync();
        JsonNode? json = null;
        try { json = JsonNode.Parse(text); } catch { }
        if (!res.IsSuccessStatusCode)
            throw new ApiException((int)res.StatusCode, json?["error"]?.GetValue<string>() ?? $"서버 오류 ({(int)res.StatusCode})");
        return json ?? new JsonObject();
    }
}
