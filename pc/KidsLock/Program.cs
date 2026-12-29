namespace KidsLock;

static class Program
{
    static Mutex? mutex;

    [STAThread]
    static void Main(string[] args)
    {
        // 한 번에 하나만 실행 (사용자 세션마다)
        mutex = new Mutex(true, @"Local\KidsLock.Guard", out bool first);
        if (!first && !args.Contains("--setup")) return;

        ApplicationConfiguration.Initialize();
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
        Application.ThreadException += (_, e) => Log(e.Exception);
        AppDomain.CurrentDomain.UnhandledException += (_, e) => Log(e.ExceptionObject as Exception);

        Config.Load();
        var guard = new Guard();
        if (args.Contains("--setup")) SetupForm.ShowSingle();
        Application.Run(guard);
    }

    public static void ReleaseMutex()
    {
        try { mutex?.ReleaseMutex(); mutex?.Dispose(); mutex = null; } catch { }
    }

    static void Log(Exception? e)
    {
        try { File.AppendAllText(Path.Combine(Config.UserDir, "error.log"), $"[{DateTime.Now:s}] {e}\n"); } catch { }
    }
}
