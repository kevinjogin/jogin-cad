using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using OpenSketch.Sw.Core;

namespace OpenSketch.Sw.Bridge
{
    /// <summary>What the KEVOS CAD Engine asked SOLIDWORKS to do, and what it got back.</summary>
    public sealed class EngineCall
    {
        public string Job;            // the engine command's id
        public string Op;
        public Dictionary<string, object> Args;
        public Dictionary<string, string> FilesIn;   // name -> path inside the job's folder
        public double TimeoutSeconds;
    }

    public sealed class EngineReply
    {
        /// <summary>A v1 result body: {ok, result, error, code}.</summary>
        public Dictionary<string, object> Body;
        /// <summary>name -> path inside the job's folder.</summary>
        public Dictionary<string, string> Files = new Dictionary<string, string>();
    }

    public sealed class EngineResult
    {
        public bool Ok;
        public string Code;
        public string Error;
        public object Result;
        /// <summary>name -> path inside the job's folder (pictures, parts).</summary>
        public Dictionary<string, string> Files = new Dictionary<string, string>();
    }

    public sealed class EngineHostOptions
    {
        /// <summary>The engine's program and its arguments (Windows: engine\python.exe -I -B -m opensketch.engine).</summary>
        public string Program;
        public string[] Arguments = new string[0];
        /// <summary>engine.json beside the engine: what it announces before it was ever started.</summary>
        public string DescriptionFile;
        /// <summary>The engine's own folder (its kernel cache).</summary>
        public string DataDir;
        public TimeSpan Idle = TimeSpan.FromMinutes(15);
        public TimeSpan CancelGrace = TimeSpan.FromSeconds(10);
        public TimeSpan StartWait = TimeSpan.FromSeconds(120);
        public long MaxMemoryBytes = 1536L * 1024 * 1024;
        /// <summary>Tests only: a narrower or wider table than <see cref="EngineHost.Allowed"/>.</summary>
        public Dictionary<string, HashSet<string>> Allowed;
    }

    /// <summary>
    /// The Companion's side of the KEVOS CAD Engine (docs/BRIDGE-PROTOCOL.md, section 10): starts the engine on the first
    /// job (no port: standard input and output only), checks its protocol, runs one job at a time, gives the engine's
    /// SOLIDWORKS calls to the Companion only when the job may make them, sends its sketch solves to the service, keeps
    /// every file inside the job's folder, cancels, ends an engine that does not stop, and starts a new one for the next
    /// job. tests/engine_host.py is the same for the Python tests.
    /// </summary>
    public sealed class EngineHost : IDisposable
    {
        public const int ProtocolVersion = 1;
        static readonly HashSet<string> GeometryOnly = new HashSet<string> { "geometry" };

        /// <summary>What each job may ask SOLIDWORKS to do (section 10.4).</summary>
        public static readonly Dictionary<string, HashSet<string>> Allowed = new Dictionary<string, HashSet<string>>
        {
            ["predict"] = GeometryOnly, ["sw_body_topology"] = GeometryOnly, ["sw_measure_items"] = GeometryOnly,
            ["sw_preview"] = GeometryOnly, ["sw_check_interference"] = GeometryOnly, ["sw_find_mate_candidates"] = GeometryOnly,
            ["sw_standard_part"] = new HashSet<string> { "import" },
            ["sw_selftest"] = new HashSet<string>
            {
                "status", "create_document", "add_features", "batch", "read", "geometry", "set_parameter", "set_equation",
                "insert_component", "add_mate", "create_drawing", "export", "save",
            },
        };

        readonly EngineHostOptions o;
        readonly Action<string> log;
        readonly object runGate = new object();
        readonly object procGate = new object();
        Process proc;
        BlockingCollection<Dictionary<string, object>> inbox;
        DateTime lastUsed = DateTime.UtcNow;
        volatile string current;
        readonly ConcurrentDictionary<string, bool> cancelled = new ConcurrentDictionary<string, bool>();
        Timer idleTimer;

        public int Starts { get; private set; }
        public List<string> Refused { get; } = new List<string>();
        public Dictionary<string, object> Hello { get; private set; }

        public EngineHost(EngineHostOptions options, Action<string> log)
        {
            o = options;
            this.log = log ?? (_ => { });
            idleTimer = new Timer(_ => StopIfIdle(), null, TimeSpan.FromMinutes(1), TimeSpan.FromMinutes(1));
        }

        /// <summary>The engine is installed (its program and description are there).</summary>
        public bool Installed => !string.IsNullOrEmpty(o.Program) && (File.Exists(o.Program) || !Path.IsPathRooted(o.Program));

        /// <summary>What hello and status announce (section 10.1), from engine.json: never starts the engine.</summary>
        public Dictionary<string, object> Announcement()
        {
            try
            {
                if (!Installed || string.IsNullOrEmpty(o.DescriptionFile) || !File.Exists(o.DescriptionFile)) return null;
                var d = Json.ParseObject(File.ReadAllText(o.DescriptionFile));
                if ((int)J.Num(d, "protocol") != ProtocolVersion || J.Str(d, "engine") == null) return null;
                return J.O("version", J.Str(d, "engine"), "protocol", (double)ProtocolVersion, "jobs", J.Arr(d, "jobs") ?? new List<object>(),
                           "tools", J.Arr(d, "tools") ?? new List<object>());
            }
            catch (Exception ex)
            {
                log("engine: its description cannot be read: " + ex.Message);
                return null;
            }
        }

        // ----------------------------------------------------------------- the process

        void Start()
        {
            lock (procGate)
            {
                if (proc != null && !proc.HasExited) return;
                var psi = new ProcessStartInfo(o.Program)
                {
                    UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true,
                    RedirectStandardError = true, StandardOutputEncoding = new UTF8Encoding(false), StandardErrorEncoding = new UTF8Encoding(false),
                };
                var args = new List<string>(o.Arguments);
                if (!string.IsNullOrEmpty(o.DataDir))
                {
                    Directory.CreateDirectory(o.DataDir);
                    args.Add("--data");
                    args.Add(o.DataDir);
                }
                psi.Arguments = string.Join(" ", args.Select(QuoteArgument));   // .NET Framework has no ArgumentList
                // nothing from the person's environment changes what Python loads
                foreach (var k in psi.Environment.Keys.Where(k => k.StartsWith("PYTHON", StringComparison.OrdinalIgnoreCase) ||
                                                                   k.StartsWith("OPENSKETCH_", StringComparison.OrdinalIgnoreCase)).ToList())
                    psi.Environment.Remove(k);
                var p = Process.Start(psi) ?? throw new IOException("the engine did not start");
                try
                {
                    p.PriorityClass = ProcessPriorityClass.BelowNormal;   // SOLIDWORKS stays responsive
                }
                catch (Exception)
                {
                }
                var box = new BlockingCollection<Dictionary<string, object>>();
                var stdin = p.StandardInput;
                stdin.AutoFlush = true;
                new Thread(() => ReadLoop(p, box)) { IsBackground = true, Name = "KEVOS engine" }.Start();
                new Thread(() => ErrLoop(p)) { IsBackground = true, Name = "KEVOS engine log" }.Start();
                if (!box.TryTake(out var hello, o.StartWait) || J.Str(hello, "t") != "hello")
                {
                    Kill(p);
                    throw new EngineException("ENGINE_FAILED", "The KEVOS CAD Engine did not start.");
                }
                if ((int)J.Num(hello, "protocol") != ProtocolVersion)
                {
                    Kill(p);
                    throw new EngineException("ENGINE_PROTOCOL", $"The KEVOS CAD Engine speaks protocol {J.Num(hello, "protocol")}, this Companion {ProtocolVersion}. Reinstall KEVOS CAD for SOLIDWORKS.");
                }
                proc = p;
                inbox = box;
                Hello = hello;
                Starts++;
                log($"engine {J.Str(hello, "engine")} started (pid {p.Id}, Python {J.Str(hello, "python")})");
            }
        }

        void ReadLoop(Process p, BlockingCollection<Dictionary<string, object>> box)
        {
            try
            {
                string line;
                while ((line = p.StandardOutput.ReadLine()) != null)
                {
                    try
                    {
                        if (Json.Parse(line) is Dictionary<string, object> m) box.Add(m);
                    }
                    catch (Exception)
                    {
                        log("engine: a line that is not JSON");
                    }
                }
            }
            catch (Exception)
            {
            }
            finally
            {
                box.CompleteAdding();
            }
        }

        void ErrLoop(Process p)
        {
            try
            {
                string line;
                while ((line = p.StandardError.ReadLine()) != null)
                    if (line.Length > 0) log("engine: " + (line.Length > 500 ? line.Substring(0, 500) : line));
            }
            catch (Exception)
            {
            }
        }

        void Send(Dictionary<string, object> m)
        {
            var p = proc;
            if (p == null) throw new IOException("no engine");
            lock (procGate) p.StandardInput.WriteLine(Json.Write(m));
        }

        void Kill(Process p)
        {
            try
            {
                if (!p.HasExited) p.Kill();
                p.WaitForExit(5000);
            }
            catch (Exception)
            {
            }
        }

        /// <summary>Ends the engine now (a stuck job, or the Companion stops).</summary>
        public void Kill()
        {
            Process p;
            lock (procGate)
            {
                p = proc;
                proc = null;
            }
            if (p != null) Kill(p);
        }

        void StopIfIdle()
        {
            try
            {
                if (current != null || proc == null || DateTime.UtcNow - lastUsed < o.Idle) return;
                log("engine: idle, stopped");
                try
                {
                    Send(J.O("t", "bye"));
                }
                catch (Exception)
                {
                }
                Process p;
                lock (procGate)
                {
                    p = proc;
                    proc = null;
                }
                if (p != null && !p.WaitForExit(5000)) Kill(p);
            }
            catch (Exception)
            {
            }
        }

        // ----------------------------------------------------------------- a job

        /// <summary>Cancels a job: one not started never runs; a running one stops at its next call, and an engine that
        /// does not answer within the grace is ended (OpenCascade cannot be interrupted).</summary>
        public void Cancel(string cid)
        {
            cancelled[cid] = true;
            if (current != cid) return;
            try
            {
                Send(J.O("t", "cancel", "id", cid));
            }
            catch (Exception)
            {
            }
            var p = proc;
            new Thread(() =>
            {
                Thread.Sleep(o.CancelGrace);
                if (current == cid && proc == p && p != null)
                {
                    log("engine: did not stop within the grace after a cancel; ended");
                    Kill();
                }
            }) { IsBackground = true }.Start();
        }

        /// <summary>One job, one at a time (section 10.3). `call` runs a SOLIDWORKS operation the job may make; `solve`
        /// asks the service's sketch solver. Never throws: a failure comes back as Ok false with its code.</summary>
        public EngineResult Run(string cid, string job, Dictionary<string, object> parameters, string work, TimeSpan timeout,
                                Func<EngineCall, EngineReply> call, Func<List<object>, bool, object> solve)
        {
            lock (runGate)
            {
                if (cancelled.TryRemove(cid, out _)) return Fail("CANCELLED", "Cancelled.");
                var name = job == "tool" ? J.Str(parameters, "name") : job;
                var table = o.Allowed ?? Allowed;
                if (name == null || !table.TryGetValue(name, out var allowed))
                    return Fail("INPUT_INVALID", $"The KEVOS CAD Engine does not run '{name}'.");
                var root = Path.GetFullPath(work).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
                try
                {
                    Start();
                }
                catch (EngineException ex)
                {
                    return Fail(ex.Code, ex.Message);
                }
                catch (Exception ex)
                {
                    return Fail("ENGINE_FAILED", "The KEVOS CAD Engine could not start: " + ex.Message);
                }
                current = cid;
                var box = inbox;
                var deadline = DateTime.UtcNow + timeout;
                var timedOut = false;
                try
                {
                    Send(J.O("t", "run", "id", cid, "job", job, "params", parameters, "work", work));
                    while (true)
                    {
                        var left = deadline - DateTime.UtcNow;
                        if (left <= TimeSpan.Zero && !timedOut)
                        {
                            timedOut = true;     // ask it to stop, then end it after the grace
                            Cancel(cid);
                            deadline = DateTime.UtcNow + o.CancelGrace + TimeSpan.FromSeconds(5);
                            continue;
                        }
                        if (!box.TryTake(out var m, left > TimeSpan.FromSeconds(1) ? TimeSpan.FromSeconds(1) : left < TimeSpan.Zero ? TimeSpan.Zero : left))
                        {
                            if (box.IsAddingCompleted)
                            {
                                lock (procGate) proc = null;
                                if (timedOut) return Fail("STILL_RUNNING", $"The KEVOS CAD Engine was still working after {(int)timeout.TotalSeconds} s; it was stopped.");
                                if (cancelled.ContainsKey(cid)) return Fail("CANCELLED", "Cancelled.");
                                return Fail("SW_EXCEPTION", "The KEVOS CAD Engine stopped while it worked on this. Try again; it starts by itself.");
                            }
                            continue;
                        }
                        switch (J.Str(m, "t"))
                        {
                            case "log":
                                log("engine: " + J.Str(m, "msg"));
                                break;
                            case "call":
                                Reply(m, Call(m, cid, name, allowed, root, call));
                                break;
                            case "solve":
                                try
                                {
                                    Reply(m, J.O("solved", solve(J.Arr(m, "sketches") ?? new List<object>(), J.Bool(m, "entities"))));
                                }
                                catch (Exception ex)
                                {
                                    Reply(m, J.O("error", ex.Message));
                                }
                                break;
                            case "done":
                                if (J.Str(m, "id") != cid) break;
                                if (!J.Bool(m, "ok"))
                                {
                                    var code = J.Str(m, "code") ?? "SW_EXCEPTION";
                                    if (timedOut && code == "CANCELLED") return Fail("STILL_RUNNING", $"The KEVOS CAD Engine was still working after {(int)timeout.TotalSeconds} s; it was stopped.");
                                    return Fail(code, J.Str(m, "error") ?? "The KEVOS CAD Engine could not do it.");
                                }
                                var res = new EngineResult { Ok = true, Result = m.TryGetValue("result", out var r) ? r : null };
                                foreach (var kv in J.Obj(m, "files") ?? new Dictionary<string, object>())
                                {
                                    var path = kv.Value as string;
                                    if (Inside(root, path) && File.Exists(path)) res.Files[kv.Key] = Path.GetFullPath(path);
                                    else log("engine: dropped a file outside the job's folder: " + path);
                                }
                                return res;
                        }
                    }
                }
                catch (Exception ex)
                {
                    log("engine: " + ex.Message);
                    Kill();
                    return Fail("SW_EXCEPTION", "The KEVOS CAD Engine failed: " + ex.Message);
                }
                finally
                {
                    current = null;
                    cancelled.TryRemove(cid, out _);
                    lastUsed = DateTime.UtcNow;
                    AfterJob();
                }
            }
        }

        Dictionary<string, object> Call(Dictionary<string, object> m, string cid, string name, HashSet<string> allowed, string root,
                                        Func<EngineCall, EngineReply> call)
        {
            var op = J.Str(m, "op");
            var args = J.Obj(m, "args") ?? new Dictionary<string, object>();
            // the job's table, and never a save to another path (a destructive op the person would be asked about)
            if (op == null || !allowed.Contains(op) || (op == "save" && J.Has(args, "path")))
            {
                lock (Refused) Refused.Add(name + ":" + op);
                log($"engine: refused {op} for {name}");
                return J.O("body", J.O("ok", false, "code", "INPUT_FORBIDDEN_FIELD", "result", new Dictionary<string, object>(),
                                         "error", $"The KEVOS CAD Engine may not ask SOLIDWORKS to {op} for {name}."));
            }
            var filesIn = new Dictionary<string, string>();
            foreach (var kv in J.Obj(m, "files_in") ?? new Dictionary<string, object>())
            {
                var p = kv.Value as string;
                if (!Inside(root, p)) return J.O("body", J.O("ok", false, "code", "INPUT_INVALID", "error", "A file outside the job's folder."));
                filesIn[kv.Key] = Path.GetFullPath(p);
            }
            if (cancelled.ContainsKey(cid)) return J.O("body", J.O("ok", false, "code", "CANCELLED", "error", "Cancelled."));
            EngineReply reply;
            try
            {
                reply = call(new EngineCall { Job = cid, Op = op, Args = args, FilesIn = filesIn, TimeoutSeconds = J.Num(m, "timeout", 240) });
            }
            catch (Exception ex)
            {
                return J.O("body", J.O("ok", false, "code", "SW_EXCEPTION", "error", ex.Message));
            }
            var files = new Dictionary<string, object>();
            foreach (var kv in reply.Files)
                if (Inside(root, kv.Value)) files[kv.Key] = Path.GetFullPath(kv.Value);
            return J.O("body", reply.Body ?? J.O("ok", false, "error", "SOLIDWORKS sent nothing."), "files", files);
        }

        void Reply(Dictionary<string, object> m, Dictionary<string, object> body)
        {
            body["t"] = "reply";
            body["id"] = J.Str(m, "id");
            Send(body);
        }

        void AfterJob()
        {
            try
            {
                var p = proc;
                if (p == null || p.HasExited) return;
                p.Refresh();
                if (p.PrivateMemorySize64 > o.MaxMemoryBytes)
                {
                    log($"engine: {p.PrivateMemorySize64 / (1024 * 1024)} MB after the job; replaced");
                    Kill();
                }
            }
            catch (Exception)
            {
            }
        }

        static bool Inside(string root, string path)
        {
            if (string.IsNullOrEmpty(path)) return false;
            try
            {
                return Path.GetFullPath(path).StartsWith(root, StringComparison.OrdinalIgnoreCase);
            }
            catch (Exception)
            {
                return false;
            }
        }

        /// <summary>One argument for a Windows command line (CommandLineToArgvW rules: quotes, and the backslashes
        /// before a quote doubled).</summary>
        public static string QuoteArgument(string a)
        {
            if (a.Length > 0 && a.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) < 0) return a;
            var sb = new StringBuilder("\"");
            var slashes = 0;
            foreach (var c in a)
            {
                if (c == '\\') { slashes++; continue; }
                if (c == '"') sb.Append('\\', slashes * 2 + 1);
                else sb.Append('\\', slashes);
                slashes = 0;
                sb.Append(c);
            }
            sb.Append('\\', slashes * 2);
            return sb.Append('"').ToString();
        }

        static EngineResult Fail(string code, string message) => new EngineResult { Ok = false, Code = code, Error = message };

        public void Dispose()
        {
            idleTimer?.Dispose();
            idleTimer = null;
            try
            {
                if (proc != null) Send(J.O("t", "bye"));
            }
            catch (Exception)
            {
            }
            var p = proc;
            proc = null;
            if (p != null && !p.WaitForExit(3000)) Kill(p);
        }
    }

    public sealed class EngineException : Exception
    {
        public readonly string Code;
        public EngineException(string code, string message) : base(message) { Code = code; }
    }
}
