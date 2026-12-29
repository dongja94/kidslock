using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

namespace KidsLock;

public record ForegroundApp(string Exe, int Pid, string? Path, bool FullScreen);

/// <summary>Windows API: 앞 창의 프로세스, 입력 대기 시간, 잠금 중 단축키 막기</summary>
public static partial class Native
{
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumProc cb, IntPtr lParam);
    [DllImport("user32.dll")] static extern IntPtr GetShellWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr h, int flags, StringBuilder name, ref int size);

    delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
    [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }

    public static TimeSpan IdleTime()
    {
        var info = new LASTINPUTINFO { cbSize = (uint)Marshal.SizeOf<LASTINPUTINFO>() };
        if (!GetLastInputInfo(ref info)) return TimeSpan.Zero;
        return TimeSpan.FromMilliseconds(unchecked((uint)Environment.TickCount - info.dwTime));
    }

    public static ForegroundApp? Foreground()
    {
        var hwnd = GetForegroundWindow();
        if (hwnd == IntPtr.Zero) return null;
        GetWindowThreadProcessId(hwnd, out var pid);
        var path = ProcessPath(pid);
        var exe = path != null ? System.IO.Path.GetFileName(path) : SafeName(pid);
        if (exe == null) return null;
        // UWP 앱(설정·계산기 등)은 ApplicationFrameHost 안에 있다: 실제 앱 프로세스를 찾는다
        if (exe.Equals("ApplicationFrameHost.exe", StringComparison.OrdinalIgnoreCase))
        {
            uint inner = 0;
            EnumChildWindows(hwnd, (h, _) =>
            {
                GetWindowThreadProcessId(h, out var p);
                if (p != pid) { inner = p; return false; }
                return true;
            }, IntPtr.Zero);
            if (inner != 0)
            {
                pid = inner;
                path = ProcessPath(pid);
                exe = path != null ? System.IO.Path.GetFileName(path) : SafeName(pid) ?? exe;
            }
        }
        bool full = false;
        if (hwnd != GetShellWindow() && GetWindowRect(hwnd, out var r))
        {
            var screen = Screen.FromHandle(hwnd).Bounds;
            full = r.Left <= screen.Left && r.Top <= screen.Top && r.Right >= screen.Right && r.Bottom >= screen.Bottom;
        }
        return new ForegroundApp(exe.ToLowerInvariant(), (int)pid, path, full);
    }

    public static string? ProcessPath(uint pid)
    {
        var h = OpenProcess(0x1000 /* QUERY_LIMITED_INFORMATION */, false, pid);
        if (h == IntPtr.Zero) return null;
        try
        {
            var sb = new StringBuilder(1024);
            int size = sb.Capacity;
            return QueryFullProcessImageName(h, 0, sb, ref size) ? sb.ToString() : null;
        }
        finally { CloseHandle(h); }
    }

    static string? SafeName(uint pid)
    {
        try { return Process.GetProcessById((int)pid).ProcessName + ".exe"; } catch { return null; }
    }

    // ---------- 잠금 화면에서 Win 키·Alt+Tab·Alt+F4·Ctrl+Esc 막기 ----------
    [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int id, HookProc fn, IntPtr mod, uint thread);
    [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hook);
    [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr w, IntPtr l);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string? name);
    delegate IntPtr HookProc(int code, IntPtr w, IntPtr l);
    [StructLayout(LayoutKind.Sequential)] struct KBDLLHOOKSTRUCT { public uint vkCode, scanCode, flags, time; public IntPtr extra; }

    static IntPtr hook = IntPtr.Zero;
    static HookProc? hookProc;   // GC 방지

    public static void BlockShortcuts(bool on)
    {
        if (on && hook == IntPtr.Zero)
        {
            hookProc = KeyboardProc;
            hook = SetWindowsHookEx(13 /* WH_KEYBOARD_LL */, hookProc, GetModuleHandle(null), 0);
        }
        else if (!on && hook != IntPtr.Zero)
        {
            UnhookWindowsHookEx(hook);
            hook = IntPtr.Zero;
        }
    }

    static IntPtr KeyboardProc(int code, IntPtr w, IntPtr l)
    {
        if (code >= 0)
        {
            var k = Marshal.PtrToStructure<KBDLLHOOKSTRUCT>(l);
            bool alt = (k.flags & 0x20) != 0;
            bool ctrl = (Control.ModifierKeys & Keys.Control) != 0;
            var key = (Keys)k.vkCode;
            if (key is Keys.LWin or Keys.RWin) return 1;
            if (alt && key is Keys.Tab or Keys.Escape or Keys.F4) return 1;
            if (ctrl && key == Keys.Escape) return 1;
        }
        return CallNextHookEx(hook, code, w, l);
    }

    // ---------- 작업 관리자 끄기 (현재 사용자 정책) ----------
    static bool? taskMgrDisabled;
    public static void DisableTaskManager(bool disable)
    {
        if (taskMgrDisabled == disable) return;
        taskMgrDisabled = disable;
        try
        {
            using var key = Microsoft.Win32.Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Policies\System");
            if (disable) key.SetValue("DisableTaskMgr", 1, Microsoft.Win32.RegistryValueKind.DWord);
            else key.DeleteValue("DisableTaskMgr", false);
        }
        catch { }
    }
}
