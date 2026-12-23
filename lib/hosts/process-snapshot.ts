// The host's process table in one read, for what the loaded sessions cost in memory (host op `loadedSessions`).
// Relative imports and no Bun APIs: the daemon runs on Node through jiti, or as the compiled binary.
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";

/** One process as the table saw it. `created`: when it started; within one snapshot a later start is the larger number
 * (ms since the epoch on Windows and macOS, clock ticks since boot on Linux). `memoryBytes`: its working set (Windows,
 * macOS) or resident set (Linux). Either is null when the table does not say. */
export interface ProcessRow {
  pid: number;
  ppid: number;
  created: number | null;
  memoryBytes: number | null;
  /** The executable's name (`ompweb-omp.exe`, `bash`); `command` its command line, when the table has it. */
  name: string;
  command?: string;
}

/** The rows of `table` in the trees rooted at the live processes `roots`: each root and, transitively, its children.
 * A child is a row whose parent pid is a member's AND that started no later than that member: Windows hands a dead
 * parent's pid to the next process, so a row older than the member carrying its parent's pid belongs to an earlier one.
 * A child of unknown start counts. A parent that already exited takes its subtree out of the table's reach. */
export function processTree(table: readonly ProcessRow[], roots: Iterable<number>, without: ReadonlySet<number> = new Set()): ProcessRow[] {
  const byPid = new Map<number, ProcessRow>();
  const children = new Map<number, ProcessRow[]>();
  for (const row of table) {
    byPid.set(row.pid, row);
    const siblings = children.get(row.ppid);
    if (siblings) siblings.push(row); else children.set(row.ppid, [row]);
  }
  const tree: ProcessRow[] = [], seen = new Set<number>();
  const queue: ProcessRow[] = [];
  for (const pid of roots) {
    const root = byPid.get(pid);
    if (root) queue.push(root);
  }
  while (queue.length > 0) {
    const row = queue.pop()!;
    if (seen.has(row.pid) || without.has(row.pid)) continue;
    seen.add(row.pid);
    tree.push(row);
    for (const child of children.get(row.pid) ?? []) {
      if (child.created !== null && row.created !== null && child.created < row.created) continue;
      queue.push(child);
    }
  }
  return tree;
}

/** How many programs a session's omp started (commands, tool servers, a browser): its tree without the omp processes
 * themselves (the session and its workers) and without the console hosts Windows adds to each. */
export function startedPrograms(tree: readonly ProcessRow[]): number {
  return tree.filter((row) => !OMP_NAME_RE.test(row.name) && row.name.toLowerCase() !== "conhost.exe").length;
}

/** The memory the table reported for `rows`; null when that is nothing (no row, or none readable). */
export function knownMemory(rows: readonly ProcessRow[]): number | null {
  let sum: number | null = null;
  for (const row of rows) if (row.memoryBytes !== null) sum = (sum ?? 0) + row.memoryBytes;
  return sum;
}

const OMP_NAME_RE = /^(?:omp|ompweb-omp)(?:\.exe)?$/i;

/** Whether `row` is omp's per-user worker daemon, which every session shares: the headless browser, tool servers and
 * background services hang off it, so their memory is no one session's. */
export function isSharedOmpDaemon(row: ProcessRow): boolean {
  return OMP_NAME_RE.test(row.name) && row.command?.includes("__omp_worker_daemon") === true;
}

/** What the web apps and the daemon run their omp for: its broker and gateway, plugin lists and probes. A session's omp
 * (a terminal's, another daemon's `--headless` child) carries none of these as its first argument. */
const OMP_HELPER_ARGS = new Set(["auth-broker", "auth-gateway", "plugin", "--version", "--runner-info", "--smoke-test"]);
const COMMAND_RE = /^\s*(?:"[^"]*"|\S+)\s+(?:"([^"]*)"|(\S+))/;

/** Whether `row` is an omp the web apps or this daemon run for themselves (its broker or gateway, a plugin list, a
 * version probe), not a session. */
export function isOmpHelper(row: ProcessRow): boolean {
  if (!OMP_NAME_RE.test(row.name)) return false;
  const match = COMMAND_RE.exec(row.command ?? "");
  return match !== null && OMP_HELPER_ARGS.has(match[1] ?? match[2]);
}

/** The omp processes this daemon does not run: a terminal's, or another daemon's sessions. `own` is every pid under
 * this daemon's channels, adopted runners included (omp starts its own worker processes, named like it). */
export function otherOmpProcesses(table: readonly ProcessRow[], own: ReadonlySet<number>): ProcessRow[] {
  return table.filter((row) => OMP_NAME_RE.test(row.name) && !own.has(row.pid) && !isOmpHelper(row));
}

/** Reads the table within `timeoutMs`; null when it cannot be read (a failed command, a timeout, an unknown platform). */
export type TableReader = (timeoutMs: number) => Promise<ProcessRow[] | null>;

/** One read per `ttlMs`, shared by every request in that time, one read at a time. A failed read is kept as long, so a
 * host whose table cannot be read is not asked again for as long. Nothing reads on a timer: only `read()` does. */
export class ProcessTableCache {
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly readTable: TableReader;
  private readonly clock: () => number;
  private cached: { table: ProcessRow[] | null; at: number } | null = null;
  private reading: Promise<ProcessRow[] | null> | null = null;

  constructor(options: { ttlMs?: number; timeoutMs?: number; read?: TableReader; now?: () => number } = {}) {
    this.ttlMs = options.ttlMs ?? 10_000;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.readTable = options.read ?? readProcessTable;
    this.clock = options.now ?? Date.now;
  }

  read(): Promise<ProcessRow[] | null> {
    if (this.cached && this.clock() - this.cached.at < this.ttlMs) return Promise.resolve(this.cached.table);
    this.reading ??= this.readTable(this.timeoutMs)
      .then((table) => {
        this.cached = { table, at: this.clock() };
        return table;
      })
      .catch(() => {
        this.cached = { table: null, at: this.clock() };
        return null;
      })
      .finally(() => { this.reading = null; });
    return this.reading;
  }
}

/** This host's process table, or null when it cannot be read (an unknown platform, a failed command, a timeout). */
export async function readProcessTable(timeoutMs: number): Promise<ProcessRow[] | null> {
  const deadline = Date.now() + timeoutMs;
  try {
    if (process.platform === "win32") return parseWindowsTable(await run(powershellPath(), ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SCRIPT], timeoutMs));
    if (process.platform === "linux") return await readLinux(deadline, timeoutMs);
    if (process.platform === "darwin") return parseMacPs(await run("ps", ["-axo", "pid=,ppid=,lstart=,rss=,command="], timeoutMs));
  } catch {
    // An unreadable table leaves the memory fields null; it never fails the op.
  }
  return null;
}

/** A command's stdout, or a rejection (it failed, or ran past `timeoutMs`). */
function run(file: string, args: string[], timeoutMs: number): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  execFile(file, args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true, encoding: "utf8" }, (error, stdout) => {
    if (error) reject(error); else resolve(stdout);
  });
  return promise;
}

function powershellPath(): string {
  return join(process.env.SystemRoot || process.env.windir || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/** One CIM query; each row's start time is already a Unix millisecond count (Windows PowerShell writes a DateTime
 * otherwise), so the answer does not depend on which PowerShell ran or how it serializes. */
const WINDOWS_SCRIPT = [
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8; $ErrorActionPreference = 'Stop';",
  "ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | ForEach-Object {",
  "  $c = $null",
  "  if ($_.CreationDate) {",
  "    $d = if ($_.CreationDate.Kind -eq 'Utc') { $_.CreationDate } else { [DateTime]::SpecifyKind($_.CreationDate, 'Local') }",
  "    $c = ([DateTimeOffset]$d).ToUnixTimeMilliseconds()",
  "  }",
  "  $m = if ($null -ne $_.WorkingSetSize) { [long]$_.WorkingSetSize } else { $null }",
  "  [pscustomobject]@{ p = [int]$_.ProcessId; pp = [int]$_.ParentProcessId; c = $c; m = $m; n = $_.Name; a = $_.CommandLine }",
  "})",
].join("\n");

interface WindowsRow { p?: unknown; pp?: unknown; c?: unknown; m?: unknown; n?: unknown; a?: unknown }

/** The Windows script's JSON: a row with no process id or parent is dropped, an unreadable field is null. */
export function parseWindowsTable(json: string): ProcessRow[] {
  const text = json.charCodeAt(0) === 0xfeff ? json.slice(1) : json;
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error("the process table is not a list");
  const rows: ProcessRow[] = [];
  for (const item of parsed as WindowsRow[]) {
    if (typeof item?.p !== "number" || typeof item.pp !== "number") continue;
    rows.push({
      pid: item.p,
      ppid: item.pp,
      created: typeof item.c === "number" && Number.isFinite(item.c) ? item.c : null,
      memoryBytes: typeof item.m === "number" && Number.isFinite(item.m) && item.m >= 0 ? item.m : null,
      name: typeof item.n === "string" ? item.n : "",
      ...(typeof item.a === "string" && item.a !== "" ? { command: item.a } : {}),
    });
  }
  return rows;
}

/** `/proc/<pid>/stat` is `pid (comm) state ppid …`: the start time (clock ticks since boot) is field 22, the resident
 * set in pages field 24. `comm` may hold spaces and parentheses, so the fields are read after the last `)`. */
export function parseLinuxStat(text: string, pageSize: number): ProcessRow | null {
  const open = text.indexOf("("), end = text.lastIndexOf(")");
  if (open < 0 || end < open) return null;
  const fields = text.slice(end + 2).split(" ");
  const pid = Number(text.slice(0, open - 1)), ppid = Number(fields[1]), started = Number(fields[19]), resident = Number(fields[21]);
  if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(ppid)) return null;
  return {
    pid,
    ppid,
    created: Number.isSafeInteger(started) && started >= 0 ? started : null,
    memoryBytes: Number.isSafeInteger(resident) && resident >= 0 ? resident * pageSize : null,
    name: text.slice(open + 1, end),
  };
}

const MAC_LINE_RE = /^\s*(\d+)\s+(\d+)\s+[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})\s+(\d+)\s+(.+)$/;
const MAC_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `ps -axo pid=,ppid=,lstart=,rss=,command=`: `lstart` as `Mon Dec 23 10:00:00 2026` (local time), `rss` in KiB, and
 * the command line last. The executable is the command's first word. */
export function parseMacPs(output: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of output.split("\n")) {
    const match = MAC_LINE_RE.exec(line);
    if (!match) continue;
    const month = MAC_MONTHS.indexOf(match[3]);
    if (month < 0) continue;
    const started = new Date(Number(match[8]), month, Number(match[4]), Number(match[5]), Number(match[6]), Number(match[7])).getTime();
    const resident = Number(match[9]);
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      created: Number.isFinite(started) ? started : null,
      memoryBytes: Number.isSafeInteger(resident) && resident >= 0 ? resident * 1024 : null,
      name: basename(match[10].split(/\s+/)[0]),
      command: match[10],
    });
  }
  return rows;
}

let linuxPageSize: number | undefined;

async function readLinux(deadline: number, timeoutMs: number): Promise<ProcessRow[]> {
  const names = (await readdir("/proc")).filter((name) => /^\d+$/.test(name));
  // The page size of nearly every Linux host when `getconf` cannot say.
  linuxPageSize ??= (await run("getconf", ["PAGESIZE"], timeoutMs).then((output) => Number(output.trim()), () => 0)) || 4096;
  const rows: ProcessRow[] = [];
  // A few dozen files at a time: a table of some hundred processes stays well under the usual open-file limit.
  for (let at = 0; at < names.length; at += 64) {
    if (Date.now() > deadline) throw new Error("the process table took too long to read");
    const batch = names.slice(at, at + 64);
    const stats = await Promise.all(batch.map((name) => readFile(`/proc/${name}/stat`, "utf8").catch(() => null)));
    for (const stat of stats) {
      const row = stat === null ? null : parseLinuxStat(stat, linuxPageSize);
      if (row) rows.push(row);
    }
  }
  // Only omp's command lines are read (the helper rule); a process that exited meanwhile is simply gone.
  await Promise.all(rows.filter((row) => OMP_NAME_RE.test(row.name)).map(async (row) => {
    const command = await readFile(`/proc/${row.pid}/cmdline`, "utf8").catch(() => null);
    if (command !== null && command !== "") row.command = command.split("\0").filter(Boolean).join(" ");
  }));
  return rows;
}
