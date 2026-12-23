// Whole-session usage for the context panel. `useAgentSession` sums the messages it has loaded (the active branch since
// the last compaction, main agent only); this sums the session's files instead: the main transcript whole (every branch,
// before and after compactions) and each artifact transcript in the session's directory (subagents and advisors), by the
// Usage page's rules (`createTranscriptUsageParser`), so the two agree on a session.
//
// Copied spend: a fork or a branch starts a new file with the history it inherited, whose entries keep their timestamps.
// Usage older than the main file's own header is `inherited` (counted, reported apart); in an artifact file (a `/tan`
// clone) it is skipped, since the original counts it.
//
// Read incrementally: per transcript the reader keeps its offset, sums and parser state, keyed by path, so a growing
// session is read only for what was appended. A transcript that shrank, was replaced (dev, ino) or whose bytes before
// the offset changed (a hash of its last ones) is read again from its start. Reads go in chunks that yield to the event
// loop between them, since the daemon relays all session traffic on this thread. One scan reads a session at a time,
// and consumes at most `budgetBytes` of new lines: `complete: false` says the next read continues.
//
// Relative imports only and no Bun APIs: the daemon loads this through plain jiti.
import { createHash } from "crypto";
import { open, type FileHandle } from "fs/promises";
import { setImmediate as nextTurn } from "timers/promises";
import { readModelsConfig, type ModelsFileConfig } from "./omp/models-config";
import { isGone, listSessionArtifactTranscripts, readSessionHeaderSync } from "./omp/session-files";
import { sessionPathKey } from "./paths";
import { createTranscriptUsageParser, type TranscriptUsageParser, type TranscriptUsageSink } from "./usage-service";
import type { UsageRecord } from "./usage-types";

export interface SessionUsageSums {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  cost: number;
}

/** Message entries of the main transcript. */
export interface SessionUsageMessages {
  user: number;
  assistant: number;
  toolCalls: number;
  toolResults: number;
  total: number;
}

/** What one session's files spent in total. */
export interface SessionUsage {
  /** Transcripts read: the session's file and each artifact transcript that exists. */
  files: number;
  messages: SessionUsageMessages;
  /** The whole session: the main agent's own and inherited spend, and every helper transcript. */
  total: SessionUsageSums;
  /** Spent from the session's artifact transcripts: subagents and advisors. Part of `total`. */
  artifacts: SessionUsageSums;
  /** Copied into the main file before it started (a fork's or a branch's history). Part of `total`. */
  inherited: SessionUsageSums;
  /** False when this read stopped at its budget: the next one reads the rest. */
  complete: boolean;
}

export interface SessionUsageReadOptions {
  /** New bytes this read consumes at most. */
  budgetBytes?: number;
  /** The parser of one transcript of the session; called again whenever a transcript is read from its start. */
  createParser?: TranscriptParserFactory;
}

export type TranscriptParserFactory = (transcript: string, mtimeMs: number, sink: TranscriptUsageSink) => TranscriptUsageParser;

/** What one read of a session consumes at most, and what it keeps for the next one. */
export const SESSION_USAGE_READ = {
  /** Bytes per read from a transcript; the event loop gets a turn between two of them. */
  chunkBytes: 1024 * 1024,
  /** The bytes before a transcript's offset whose hash tells an append from a rewrite. */
  tailBytes: 32 * 1024,
  /** New bytes one read of a session consumes at most. */
  budgetBytes: 128 * 1024 * 1024,
  /** Readers kept: each weighs one, and each 32 `task` summaries of its transcript one more. */
  maxWeight: 4096,
} as const;

/** The Usage page's parser for one transcript of `sessionFile`. */
export function createTranscriptParser(sessionFile: string): TranscriptParserFactory {
  let models: ModelsFileConfig | undefined;
  return (transcript, mtimeMs, sink) => createTranscriptUsageParser(
    transcript,
    sessionFile,
    transcript !== sessionFile ? readSessionHeaderSync(sessionFile) : null,
    mtimeMs,
    models ??= readModelsConfig(),
    sink,
  );
}

/** A `task` result's summary of a subagent's usage, which that subagent's own transcript may count in full. */
interface TaskSummary {
  at: number;
  subagentFile: string | undefined;
  /** Copied into the main file before it started. */
  inherited: boolean;
  sums: SessionUsageSums;
}

/** What the reader keeps of one transcript between two reads. */
interface TranscriptScan {
  path: string;
  /** The session's own file; false for an artifact transcript. */
  main: boolean;
  dev: bigint;
  ino: bigint;
  /** Bytes through the last newline fed to the parser. */
  offset: number;
  /** Bytes fed: `offset`, plus a final line that is complete JSON but not yet newline-terminated. */
  fed: number;
  /** Hash of the last `tailBytes` before `offset`, as taken at `tailOffset`. */
  tail: string;
  tailOffset: number;
  /** Hash of the unterminated line between `offset` and `fed`. */
  dangling: string | null;
  parser: TranscriptUsageParser;
  usage: TranscriptUsageState;
}

/** What a transcript's parser recorded. */
interface TranscriptUsageState {
  /** Usage recorded after the file started. */
  own: SessionUsageSums;
  /** Copied into the main file before it started. */
  inherited: SessionUsageSums;
  /** Earliest record time; Infinity until the transcript has one. */
  firstUse: number;
  summaries: TaskSummary[];
  /** The main file's message entries. */
  messages: SessionUsageMessages;
}

/** Readers in touch order: the first entry is the one read longest ago. */
const scans = new Map<string, TranscriptScan>();
/** Each session's transcripts as its last read listed them. */
const sessionTranscripts = new Map<string, string[]>();
const inFlight = new Map<string, Promise<SessionUsage>>();
let cachedWeight = 0;

const EMPTY_HASH = createHash("sha1").digest("hex");
const weightOf = (scan: TranscriptScan) => 1 + scan.usage.summaries.length / 32;
const zero = (): SessionUsageSums => ({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 });
const noMessages = (): SessionUsageMessages => ({ user: 0, assistant: 0, toolCalls: 0, toolResults: 0, total: 0 });
const sumsOf = (record: UsageRecord): SessionUsageSums => ({
  input: record.input,
  output: record.output,
  reasoning: record.reasoning,
  cacheRead: record.cacheRead,
  cacheWrite: record.cacheWrite,
  total: record.totalTokens,
  cost: record.cost,
});

function add(sums: SessionUsageSums, other: SessionUsageSums): void {
  sums.input += other.input;
  sums.output += other.output;
  sums.reasoning += other.reasoning;
  sums.cacheRead += other.cacheRead;
  sums.cacheWrite += other.cacheWrite;
  sums.total += other.total;
  sums.cost += other.cost;
}

function hashOf(bytes: Uint8Array): string {
  return createHash("sha1").update(bytes).digest("hex");
}

/** The `length` bytes at `position`, or fewer when the file ends first. */
async function readAt(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return filled === length ? buffer : buffer.subarray(0, filled);
}

function forget(path: string): void {
  const scan = scans.get(path);
  if (scan) {
    scans.delete(path);
    cachedWeight -= weightOf(scan);
  }
}

/** Keeps `scan` for the next read, dropping the readers read longest ago past the cache's weight. */
function remember(scan: TranscriptScan): void {
  scans.delete(scan.path);
  scans.set(scan.path, scan);
  cachedWeight += weightOf(scan);
  while (cachedWeight > SESSION_USAGE_READ.maxWeight && scans.size > 1) {
    const oldest = scans.keys().next().value as string;
    forget(oldest);
  }
}

function startScan(path: string, main: boolean, stats: { dev: bigint; ino: bigint; mtimeMs: bigint }, parse: TranscriptParserFactory): TranscriptScan {
  const usage: TranscriptUsageState = { own: zero(), inherited: zero(), firstUse: Infinity, summaries: [], messages: noMessages() };
  const sink: TranscriptUsageSink = {
    onRecord: (record, headerAt) => {
      usage.firstUse = Math.min(usage.firstUse, record.timestamp);
      // Copied spend counts once: in the main file (as inherited), or for a clone's copy of it in the original.
      const copied = headerAt !== null && record.timestamp < headerAt;
      if (copied && !main) return;
      if (record.subagentFile !== undefined) {
        usage.summaries.push({ at: record.timestamp, subagentFile: record.subagentFile, inherited: copied, sums: sumsOf(record) });
        return;
      }
      add(copied ? usage.inherited : usage.own, sumsOf(record));
    },
    // Only the main file's messages are counted; elsewhere a message line without usage is not parsed.
    ...(main ? {
      onMessage: (role: unknown, toolCalls: number) => {
        usage.messages.total += 1;
        if (role === "user") usage.messages.user += 1;
        else if (role === "assistant") {
          usage.messages.assistant += 1;
          usage.messages.toolCalls += toolCalls;
        } else if (role === "toolResult") {
          usage.messages.toolResults += 1;
        }
      },
    } : {}),
  };
  return {
    path,
    main,
    dev: stats.dev,
    ino: stats.ino,
    offset: 0,
    fed: 0,
    tail: EMPTY_HASH,
    tailOffset: 0,
    dangling: null,
    parser: parse(path, Number(stats.mtimeMs), sink),
    usage,
  };
}

/** Reads what was appended to one transcript since `previous` read it (all of it without `previous`, or when it was
 * rewritten), within `budget.left`. A transcript that is gone is null. */
async function readTranscript(path: string, main: boolean, previous: TranscriptScan | undefined, buffer: Buffer, budget: { left: number }, parse: TranscriptParserFactory): Promise<{ scan: TranscriptScan | null; complete: boolean }> {
  let handle: FileHandle;
  try {
    handle = await open(path, "r");
  } catch (error) {
    if (isGone(error)) return { scan: null, complete: true };
    throw error;
  }
  try {
    const stats = await handle.stat({ bigint: true });
    // Nothing to read or to resume: an empty transcript counts as none until it has content.
    if (!stats.isFile() || stats.size === BigInt(0)) return { scan: null, complete: true };
    const size = Number(stats.size);
    let scan = previous && previous.dev === stats.dev && previous.ino === stats.ino && size >= previous.fed ? previous : undefined;
    if (scan) {
      // The same file, and what was read before is still there: an append leaves these bytes as they were.
      const from = Math.max(0, scan.offset - SESSION_USAGE_READ.tailBytes);
      if (hashOf(await readAt(handle, from, scan.offset - from)) !== scan.tail) {
        scan = undefined;
      } else if (scan.fed > scan.offset) {
        // Its last line was fed without a newline: it must still be that same line.
        const line = await readAt(handle, scan.offset, scan.fed - scan.offset);
        const next = size > scan.fed ? await readAt(handle, scan.fed, 1) : null;
        if (hashOf(line) !== scan.dangling || (next !== null && next[0] !== 10)) {
          scan = undefined;
        } else if (next === null) {
          return { scan, complete: true };
        } else {
          scan.offset = scan.fed + 1;
          scan.dangling = null;
        }
      }
    }
    scan ??= startScan(path, main, stats, parse);

    const { parser } = scan;
    let position = scan.offset;
    // The bytes after the last newline of the chunks read so far: a line that is not complete yet.
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    // Whether the line in progress began while the budget lasted: such a line is still fed to its end.
    let withinBudget = budget.left > 0;
    let reachedEnd = false;
    read: for (;;) {
      const remaining = size - position - pendingBytes;
      if (remaining <= 0) {
        reachedEnd = true;
        break;
      }
      if (budget.left <= 0 && !withinBudget) break;
      const want = Math.min(buffer.length, remaining);
      const { bytesRead } = await handle.read(buffer, 0, want, position + pendingBytes);
      if (bytesRead === 0) {
        // Shorter than stat said: the next read finds it shrunk and starts over.
        reachedEnd = true;
        break;
      }
      const data = pendingBytes > 0 ? Buffer.concat([...pending, buffer.subarray(0, bytesRead)]) : buffer.subarray(0, bytesRead);
      let from = 0;
      for (let newline = data.indexOf(10); newline >= 0; newline = data.indexOf(10, from)) {
        // Whole lines past the budget wait for the next read, which starts again at `position`.
        if (budget.left <= 0) {
          pending = [];
          pendingBytes = 0;
          break read;
        }
        const length = newline + 1 - from;
        parser.line(data.toString("utf8", from, newline));
        position += length;
        budget.left -= length;
        from = newline + 1;
      }
      // What follows the last newline is not a whole line yet; the next round or read brings the rest.
      pending = from < data.length ? [Buffer.from(data.subarray(from))] : [];
      pendingBytes = pending.length > 0 ? pending[0].length : 0;
      withinBudget = budget.left > 0;
      if (bytesRead < want) {
        reachedEnd = true;
        break;
      }
      if (size - position - pendingBytes > 0) await nextTurn();
    }
    scan.offset = position;
    scan.fed = position;
    scan.dangling = null;
    // A transcript that does not end with a newline (a legacy title rewrite) still holds that last entry.
    if (reachedEnd && pendingBytes > 0 && parser.line(pending[0].toString("utf8"))) {
      scan.fed = position + pendingBytes;
      scan.dangling = hashOf(pending[0]);
    }
    if (scan.offset !== scan.tailOffset) {
      const from = Math.max(0, scan.offset - SESSION_USAGE_READ.tailBytes);
      scan.tail = hashOf(await readAt(handle, from, scan.offset - from));
      scan.tailOffset = scan.offset;
    }
    return { scan, complete: reachedEnd };
  } finally {
    await handle.close();
  }
}

function totalsOf(main: TranscriptScan | null, artifacts: TranscriptScan[], complete: boolean): SessionUsage {
  const usage: SessionUsage = {
    files: artifacts.length + (main ? 1 : 0),
    messages: main?.usage.messages ?? noMessages(),
    total: zero(),
    artifacts: zero(),
    inherited: zero(),
    complete,
  };
  // A `task` result summarizes its subagent's usage. While that subagent's transcript has usage from before the summary
  // it counts the spend in full and the summary counts nothing; one that only reuses the subagent's id later does not
  // cover it (the rule the Usage page's report applies).
  const firstUse = new Map(artifacts.map((scan) => [sessionPathKey(scan.path), scan.usage.firstUse]));
  for (const scan of [...artifacts, ...(main ? [main] : [])]) {
    const own = zero();
    const inherited = zero();
    for (const summary of scan.usage.summaries) {
      if (summary.subagentFile !== undefined && (firstUse.get(sessionPathKey(summary.subagentFile)) ?? Infinity) <= summary.at) continue;
      add(summary.inherited ? inherited : own, summary.sums);
    }
    add(own, scan.usage.own);
    add(inherited, scan.usage.inherited);
    if (scan.main) {
      add(usage.total, own);
      add(usage.total, inherited);
      add(usage.inherited, inherited);
    } else {
      add(usage.artifacts, own);
    }
  }
  add(usage.total, usage.artifacts);
  return usage;
}

async function scanSession(sessionFile: string, budgetBytes: number, parse: TranscriptParserFactory): Promise<SessionUsage> {
  const artifacts = listSessionArtifactTranscripts(sessionFile, true);
  const transcripts = [sessionFile, ...artifacts];
  for (const path of sessionTranscripts.get(sessionFile) ?? []) {
    if (!transcripts.includes(path)) forget(path);
  }
  sessionTranscripts.set(sessionFile, transcripts);

  const buffer = Buffer.allocUnsafe(SESSION_USAGE_READ.chunkBytes);
  const budget = { left: budgetBytes };
  const read = new Map<string, TranscriptScan | null>();
  let complete = true;
  // The helpers first: whether a `task` summary counts is decided against their transcripts.
  for (const path of [...artifacts, sessionFile]) {
    const previous = scans.get(path);
    forget(path);
    const result = await readTranscript(path, path === sessionFile, previous, buffer, budget, parse);
    read.set(sessionPathKey(path), result.scan);
    if (result.scan) remember(result.scan);
    complete = complete && result.complete;
  }
  return totalsOf(read.get(sessionPathKey(sessionFile)) ?? null, artifacts.flatMap((path) => read.get(sessionPathKey(path)) ?? []), complete);
}

/** The session's usage from its files, read on the host that owns them (the daemon's). A read that meets another one of
 * the same session in flight gets its answer: one scan reads a session at a time. */
export function sumSessionUsage(sessionFile: string, options: SessionUsageReadOptions = {}): Promise<SessionUsage> {
  const running = inFlight.get(sessionFile);
  if (running) return running;
  const read = scanSession(sessionFile, options.budgetBytes ?? SESSION_USAGE_READ.budgetBytes, options.createParser ?? createTranscriptParser(sessionFile))
    .finally(() => inFlight.delete(sessionFile));
  inFlight.set(sessionFile, read);
  return read;
}
