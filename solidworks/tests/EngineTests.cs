using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;
using OpenSketch.Sw.Bridge;
using OpenSketch.Sw.Core;
using Xunit;

namespace OpenSketch.Sw.Tests
{
    /// <summary>
    /// The Companion's side of the KEVOS CAD Engine (EngineHost, docs/BRIDGE-PROTOCOL.md section 10) against a stand-in
    /// engine (a short Python script with no packages: every CI runner has Python), and, where the kernel is installed,
    /// against the real engine (opensketch/engine.py): the job's allowed SOLIDWORKS operations, its folder, sketch solves,
    /// a wrong protocol, cancel, a stuck or broken engine, a time limit and the restart after each.
    /// </summary>
    public sealed class EngineTests : IDisposable
    {
        static readonly string Python = FindPython();
        static readonly string Root = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "../../../../.."));
        readonly string dir = Path.Combine(Path.GetTempPath(), "kevos-engine-test-" + Guid.NewGuid().ToString("N"));
        readonly List<string> logs = new List<string>();
        readonly List<EngineHost> hosts = new List<EngineHost>();

        public EngineTests() => Directory.CreateDirectory(dir);

        public void Dispose()
        {
            foreach (var h in hosts) h.Dispose();
            try
            {
                Directory.Delete(dir, true);
            }
            catch (Exception)
            {
            }
        }

        static string FindPython()
        {
            foreach (var p in new[] { "python3", "python" })
            {
                try
                {
                    using var pr = Process.Start(new ProcessStartInfo(p, "-c \"print(1)\"") { RedirectStandardOutput = true, UseShellExecute = false });
                    if (pr != null && pr.WaitForExit(20000) && pr.ExitCode == 0) return p;
                }
                catch (Exception)
                {
                }
            }
            return null;
        }

        // A stand-in engine: hello, then for each run the behaviour its params name.
        const string Fake = @"
import json, os, sys, time
proto = int(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1].isdigit() else 1
def send(m):
    sys.stdout.write(json.dumps(m) + '\n'); sys.stdout.flush()
send({'t': 'hello', 'engine': '9.9.9', 'protocol': proto, 'jobs': ['tool'], 'tools': ['sw_body_topology']})
n = 0
def ask(m):
    global n
    n += 1
    m['id'] = 'k%d' % n
    send(m)
    while True:
        r = json.loads(sys.stdin.readline())
        if r.get('t') == 'reply' and r.get('id') == m['id']:
            return r
for line in sys.stdin:
    m = json.loads(line)
    if m.get('t') == 'bye':
        break
    if m.get('t') != 'run':
        continue
    job, work, p = m['id'], m['work'], m['params']
    how = p.get('how', '')
    if how == 'hang':
        time.sleep(600)
    if how == 'crash':
        os._exit(3)
    out = {}
    for op in p.get('ops', []):
        r = ask({'t': 'call', 'job': job, 'op': op, 'args': {'doc': 'Box'}, 'timeout': 30, 'files_in': {}})
        out[op] = r.get('body')
    if p.get('solve'):
        out['solve'] = ask({'t': 'solve', 'job': job, 'sketches': [{'id': 's1', 'entities': [], 'constraints': []}], 'entities': True})
    if p.get('escape'):
        r = ask({'t': 'call', 'job': job, 'op': 'geometry', 'args': {}, 'timeout': 30, 'files_in': {'file': '/etc/passwd'}})
        out['escape'] = r.get('body')
    pic = os.path.join(work, 'engine-1-image.png')
    open(pic, 'wb').write(b'PNG')
    send({'t': 'done', 'id': job, 'ok': True, 'result': out, 'files': {'engine-1-image.png': pic, 'stolen': '/etc/hostname'}})
";

        EngineHost Host(string proto = "1", TimeSpan? grace = null)
        {
            var script = Path.Combine(dir, "fake_engine.py");
            File.WriteAllText(script, Fake);
            var desc = Path.Combine(dir, "engine.json");
            File.WriteAllText(desc, "{\"engine\":\"9.9.9\",\"protocol\":1,\"jobs\":[\"tool\"],\"tools\":[\"sw_body_topology\"]}");
            var h = new EngineHost(new EngineHostOptions
            {
                Program = Python, Arguments = new[] { "-I", script, proto }, DescriptionFile = desc,
                CancelGrace = grace ?? TimeSpan.FromSeconds(2), StartWait = TimeSpan.FromSeconds(60),
            }, s => { lock (logs) logs.Add(s); });
            hosts.Add(h);
            return h;
        }

        string Work()
        {
            var w = Path.Combine(dir, "spool", "cmd_" + Guid.NewGuid().ToString("N").Substring(0, 26).ToUpperInvariant());
            Directory.CreateDirectory(w);
            return w;
        }

        static Dictionary<string, object> Tool(string name, params object[] kv)
        {
            var p = J.O(kv);
            p["name"] = name;
            return p;
        }

        [Fact]
        public void AnnouncesFromItsDescriptionWithoutStarting()
        {
            if (Python == null) return;
            var h = Host();
            var a = h.Announcement();
            Assert.Equal("9.9.9", J.Str(a, "version"));
            Assert.Equal(1.0, J.Num(a, "protocol"));
            Assert.Equal(0, h.Starts);
            File.WriteAllText(Path.Combine(dir, "engine.json"), "{\"engine\":\"2.0.0\",\"protocol\":2}");
            Assert.Null(h.Announcement());   // another protocol: not announced, so never sent a job
        }

        [Fact]
        public void RunsAJobAndGivesItOnlyTheOperationsItMayAsk()
        {
            if (Python == null) return;
            var h = Host();
            var asked = new List<string>();
            var work = Work();
            var res = h.Run("cmd_A", "tool", Tool("sw_body_topology", "ops", new List<object> { "geometry", "delete", "save" }, "solve", true), work,
                            TimeSpan.FromSeconds(60),
                            c =>
                            {
                                asked.Add(c.Op);
                                var f = Path.Combine(work, "p.step");
                                File.WriteAllText(f, "ISO-10303-21;");
                                return new EngineReply { Body = J.O("ok", true, "result", J.O("kind", "part")), Files = { ["p.step"] = f, ["x"] = "/etc/hostname" } };
                            },
                            (sk, ent) => J.O("s1", J.O("dof", 0.0, "status", "well")));
            Assert.True(res.Ok, res.Error);
            Assert.Equal(new[] { "geometry" }, asked);   // delete and save were never put to SOLIDWORKS
            var r = J.Obj(res.Result);
            Assert.True(J.Bool(J.Obj(r, "geometry"), "ok"));
            Assert.Equal("INPUT_FORBIDDEN_FIELD", J.Str(J.Obj(r, "delete"), "code"));
            Assert.Equal("INPUT_FORBIDDEN_FIELD", J.Str(J.Obj(r, "save"), "code"));
            Assert.Equal("well", J.Str(J.Obj(J.Obj(J.Obj(r, "solve"), "solved"), "s1"), "status"));
            Assert.Equal(new[] { "sw_body_topology:delete", "sw_body_topology:save" }, h.Refused);
            // the picture inside the job's folder comes back; a file outside it never does
            Assert.Equal(new[] { "engine-1-image.png" }, res.Files.Keys.ToArray());
            Assert.StartsWith(Path.GetFullPath(work), res.Files["engine-1-image.png"]);
        }

        [Fact]
        public void RefusesFilesOutsideTheJobsFolderAndUnknownJobs()
        {
            if (Python == null) return;
            var h = Host();
            var called = 0;
            var res = h.Run("cmd_B", "tool", Tool("sw_body_topology", "escape", true), Work(), TimeSpan.FromSeconds(60),
                            c => { called++; return new EngineReply { Body = J.O("ok", true) }; }, (a, b) => null);
            Assert.True(res.Ok);
            Assert.Equal(0, called);
            Assert.Equal("INPUT_INVALID", J.Str(J.Obj(J.Obj(res.Result), "escape"), "code"));
            var bad = h.Run("cmd_C", "tool", Tool("sw_delete_everything"), Work(), TimeSpan.FromSeconds(60), c => null, (a, b) => null);
            Assert.False(bad.Ok);
            Assert.Equal("INPUT_INVALID", bad.Code);
        }

        [Fact]
        public void RefusesAnEngineThatSpeaksAnotherProtocol()
        {
            if (Python == null) return;
            var h = Host("9");
            var res = h.Run("cmd_D", "tool", Tool("sw_body_topology"), Work(), TimeSpan.FromSeconds(60), c => null, (a, b) => null);
            Assert.False(res.Ok);
            Assert.Equal("ENGINE_PROTOCOL", res.Code);
            Assert.Equal(0, h.Starts);
        }

        [Fact]
        public void CancelEndsAStuckEngineAndTheNextJobStartsANewOne()
        {
            if (Python == null) return;
            var h = Host(grace: TimeSpan.FromSeconds(2));
            EngineResult res = null;
            var t = new Thread(() => res = h.Run("cmd_E", "tool", Tool("sw_body_topology", "how", "hang"), Work(), TimeSpan.FromSeconds(120),
                                                 c => null, (a, b) => null));
            t.Start();
            var until = DateTime.UtcNow.AddSeconds(30);
            while (h.Starts == 0 && DateTime.UtcNow < until) Thread.Sleep(100);
            Thread.Sleep(500);
            var sw = Stopwatch.StartNew();
            h.Cancel("cmd_E");
            Assert.True(t.Join(30000));
            Assert.False(res.Ok);
            Assert.Equal("CANCELLED", res.Code);
            Assert.True(sw.Elapsed < TimeSpan.FromSeconds(15), sw.Elapsed.ToString());
            var next = h.Run("cmd_F", "tool", Tool("sw_body_topology"), Work(), TimeSpan.FromSeconds(60), c => null, (a, b) => null);
            Assert.True(next.Ok, next.Error);
            Assert.Equal(2, h.Starts);
        }

        [Fact]
        public void AJobCancelledBeforeItStartsNeverRuns()
        {
            if (Python == null) return;
            var h = Host();
            h.Cancel("cmd_G");
            var res = h.Run("cmd_G", "tool", Tool("sw_body_topology", "ops", new List<object> { "geometry" }), Work(), TimeSpan.FromSeconds(60),
                            c => throw new Exception("must not run"), (a, b) => null);
            Assert.Equal("CANCELLED", res.Code);
            Assert.Equal(0, h.Starts);
        }

        [Fact]
        public void ATimeLimitStopsTheJobAndAnEngineThatExitsIsRestarted()
        {
            if (Python == null) return;
            var h = Host(grace: TimeSpan.FromSeconds(1));
            var res = h.Run("cmd_H", "tool", Tool("sw_body_topology", "how", "hang"), Work(), TimeSpan.FromSeconds(3), c => null, (a, b) => null);
            Assert.Equal("STILL_RUNNING", res.Code);
            var crash = h.Run("cmd_I", "tool", Tool("sw_body_topology", "how", "crash"), Work(), TimeSpan.FromSeconds(60), c => null, (a, b) => null);
            Assert.Equal("SW_EXCEPTION", crash.Code);
            var ok = h.Run("cmd_J", "tool", Tool("sw_body_topology"), Work(), TimeSpan.FromSeconds(60), c => null, (a, b) => null);
            Assert.True(ok.Ok, ok.Error);
            Assert.Equal(3, h.Starts);
        }

        [Fact]
        public void QuotesArgumentsForTheWindowsCommandLine()
        {
            Assert.Equal("-I", EngineHost.QuoteArgument("-I"));
            Assert.Equal("\"C:\\Program Files\\KEVOS\\Bridge\\engine\"", EngineHost.QuoteArgument("C:\\Program Files\\KEVOS\\Bridge\\engine"));
            Assert.Equal("\"a \\\"b\\\"\"", EngineHost.QuoteArgument("a \"b\""));
            Assert.Equal("\"C:\\data dir\\\\\"", EngineHost.QuoteArgument("C:\\data dir\\"));
            Assert.Equal("\"\"", EngineHost.QuoteArgument(""));
        }

        /// <summary>The real engine (opensketch/engine.py with build123d and OpenCascade), where the kernel is installed:
        /// a standard part is made in the engine and handed to "SOLIDWORKS" as a STEP file in the job's folder.</summary>
        [Fact]
        public void TheRealEngineMakesAStandardPart()
        {
            if (Python == null || !File.Exists(Path.Combine(Root, "opensketch", "engine.py"))) return;
            using (var check = Process.Start(new ProcessStartInfo(Python, "-c \"import build123d, bd_warehouse\"") { UseShellExecute = false, WorkingDirectory = Root,
                                                                                                                   RedirectStandardError = true }))
            {
                if (check == null || !check.WaitForExit(120000) || check.ExitCode != 0) return;   // no kernel on this runner
            }
            var boot = "import sys; sys.path.insert(0, " + Json.Write(Root) + "); from opensketch.engine import main; sys.exit(main())";
            var h = new EngineHost(new EngineHostOptions { Program = Python, Arguments = new[] { "-c", boot }, DataDir = Path.Combine(dir, "data") },
                                   s => { lock (logs) logs.Add(s); });
            hosts.Add(h);
            var work = Work();
            string got = null;
            var res = h.Run("cmd_K", "tool", J.O("name", "sw_standard_part", "arguments", J.O("kind", "hex_nut", "size", "M6-1", "length", null, "folder", null, "device", null),
                                                 "context", J.O("status", J.O("connected", true))), work, TimeSpan.FromSeconds(300),
                            c =>
                            {
                                Assert.Equal("import", c.Op);
                                var f = c.FilesIn["file"];
                                Assert.StartsWith(Path.GetFullPath(work), f);
                                got = File.ReadAllText(f).Substring(0, 13);
                                return new EngineReply { Body = J.O("ok", true, "result", J.O("doc", "C:\\Toolbox\\Nut.SLDPRT", "kind", "part")) };
                            }, (a, b) => null);
            Assert.True(res.Ok, res.Error + "\n" + string.Join("\n", logs.TakeLast(20)));
            Assert.Equal("ISO-10303-21;", got);
            var text = J.Str(J.Obj(J.Arr(J.Obj(res.Result), "content")[0]), "text");
            Assert.Contains("\"doc\": \"C:\\\\Toolbox\\\\Nut.SLDPRT\"", text);
            Assert.Contains("\"standard\"", text);
            Assert.Equal(1, h.Starts);
        }
    }
}
