import assert from "node:assert/strict";
import test from "node:test";
import { isSharedOmpDaemon, knownMemory, otherOmpProcesses, parseLinuxStat, parseMacPs, parseWindowsTable, ProcessTableCache, processTree, startedPrograms } from "./process-snapshot.ts";

const row = (pid, ppid, created, memoryBytes, name = "bash", command) => ({ pid, ppid, created, memoryBytes, name, ...(command === undefined ? {} : { command }) });

test("a session's memory is its whole process tree, without the children of a reused parent pid", () => {
  const table = [
    row(10, 1, 1000, 300, "ompweb-omp.exe", "omp --headless"), // the session's omp
    row(11, 10, 1001, 100, "node"), // its MCP server
    row(12, 11, 1002, 50), // the server's child
    row(13, 10, 900, 70), // started before pid 10 did: a child of the earlier process that held pid 10
    row(14, 10, null, 40), // a child of unknown start counts
    row(20, 1, 1000, 500, "omp.exe", "omp"), // a terminal's omp: not this daemon's
    row(21, 1, 1000, 20, "omp.exe", "omp auth-broker --port 1"), // a helper: not a session
  ];
  const tree = processTree(table, [10]);
  assert.deepEqual(tree.map((item) => item.pid).sort(), [10, 11, 12, 14]);
  assert.equal(knownMemory(tree), 300 + 100 + 50 + 40);
  // A root the table no longer has is nothing, not an error; nothing readable sums to null.
  assert.deepEqual(processTree(table, [99]), []);
  assert.equal(knownMemory([]), null);
  assert.equal(knownMemory([row(1, 1, 1, null), row(2, 1, 1, null)]), null);
  assert.equal(knownMemory([row(1, 1, 1, null), row(2, 1, 1, 5)]), 5);
  assert.deepEqual(otherOmpProcesses(table, new Set(tree.map((item) => item.pid))).map((item) => item.pid), [20]);
});

test("omp's shared daemon and what it runs belong to no session, even when a session started it", () => {
  const table = [
    row(10, 1, 1000, 300, "ompweb-omp.exe", "omp --headless"),
    row(11, 10, 1001, 100, "ompweb-omp.exe", "omp __omp_worker_js_eval_process"),
    row(30, 10, 1002, 200, "ompweb-omp.exe", "omp __omp_worker_daemon"),
    row(31, 30, 1003, 900, "chrome.exe"),
    row(32, 30, 1004, 70, "ompweb-omp.exe", "omp --headless"), // a session the daemon runs keeps its own memory
  ];
  const shared = new Set(table.filter(isSharedOmpDaemon).map((item) => item.pid));
  assert.deepEqual([...shared], [30]);
  assert.equal(knownMemory(processTree(table, [10], shared)), 400);
  assert.equal(knownMemory(processTree(table, shared, new Set([10, 32]))), 1100);
});

test("the table is read once per ttl, one read at a time, and a failed read is kept as long", async () => {
  let reads = 0, now = 0, fail = false;
  const cache = new ProcessTableCache({ ttlMs: 10, now: () => now, read: async () => { reads++; if (fail) throw new Error("no table"); return [row(1, 1, 1, 1)]; } });
  const [first, second] = await Promise.all([cache.read(), cache.read()]);
  assert.deepEqual([reads, first, second], [1, [row(1, 1, 1, 1)], [row(1, 1, 1, 1)]]);
  now = 9; await cache.read(); assert.equal(reads, 1);
  now = 10; fail = true; assert.equal(await cache.read(), null); assert.equal(reads, 2);
  now = 15; assert.equal(await cache.read(), null, "a host whose table cannot be read is not asked again at once");
  now = 20; fail = false; assert.equal((await cache.read()).length, 1); assert.equal(reads, 3);
});

test("the platform readers keep what the table says and leave the rest null", () => {
  // Windows PowerShell may start its output with a byte-order mark.
  const windows = parseWindowsTable('\ufeff[{"p":1,"pp":0,"c":1700000000000,"m":"12","n":"omp.exe","a":"\\"C:\\\\x\\\\omp.exe\\" --headless"},{"p":2,"pp":1,"m":4096,"n":""},{"p":"x","pp":0}]');
  assert.deepEqual(windows, [
    { pid: 1, ppid: 0, created: 1700000000000, memoryBytes: null, name: "omp.exe", command: '"C:\\x\\omp.exe" --headless' },
    { pid: 2, ppid: 1, created: null, memoryBytes: 4096, name: "" },
  ]);
  // /proc/<pid>/stat: pid (comm) state ppid ... starttime (field 22) rss in pages (field 24); comm may hold spaces.
  const stat = (pid, comm, state, ppid, started, resident) => `${pid} (${comm}) ${[state, ppid, ...new Array(17).fill(0), started, 0, resident].join(" ")}`;
  assert.deepEqual(parseLinuxStat(stat(123, "omp worker", "S", 45, 987654, 512), 4096), { pid: 123, ppid: 45, created: 987654, memoryBytes: 512 * 4096, name: "omp worker" });
  assert.equal(parseLinuxStat("bad", 4096), null);
  assert.deepEqual(parseLinuxStat(stat(5, "x", "S", 1, 10, "oops"), 4096), { pid: 5, ppid: 1, created: 10, memoryBytes: null, name: "x" });
  // ps -axo pid=,ppid=,lstart=,rss=,command=
  const mac = parseMacPs("  501     1 Mon Dec 23 10:00:00 2026   12345 /opt/homebrew/bin/omp --headless\n  502   501 Tue Dec  2 09:05:07 2026       0 node server.js\n  nonsense\n");
  assert.deepEqual(mac.map((item) => [item.pid, item.ppid, item.created, item.memoryBytes, item.name, item.command]), [
    [501, 1, new Date(2026, 11, 23, 10, 0, 0).getTime(), 12345 * 1024, "omp", "/opt/homebrew/bin/omp --headless"],
    [502, 501, new Date(2026, 11, 2, 9, 5, 7).getTime(), 0, "node", "node server.js"],
  ]);
});

test("an idle session started no programs: its own omp workers and Windows console hosts do not count", () => {
  const row = (pid, ppid, name) => ({ pid, ppid, name, created: pid, memoryBytes: 1 });
  const idle = [row(1, 0, "ompweb-omp.exe"), row(2, 1, "conhost.exe"), row(3, 1, "ompweb-omp.exe")];
  assert.equal(startedPrograms(processTree(idle, [1])), 0);
  assert.equal(startedPrograms(processTree([...idle, row(4, 1, "bash.exe"), row(5, 3, "node.exe")], [1])), 2);
});
