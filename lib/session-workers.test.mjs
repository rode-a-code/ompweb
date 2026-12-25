import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { linkHost, linkLocalDaemon, listedSession } from "./hosts/link-driver.test-helper.mjs";

const {
  looksLikeWorkerOrder,
  parseSessionWorkerMarks,
  partitionWorkerSessions,
  restoreSessionWorkerMark,
  sessionIsWorker,
  sessionWorkerMarksEqual,
  withSessionWorkerMarked,
  withSessionWorkerMarksMoved,
  withSessionWorkersUnmarked,
} = await import("./session-workers.ts");
const { forgetSessionWorkerMarks, moveSessionWorkerMark, setSessionWorkerMarked } = await import("./session-worker-registry.ts");
const listRoute = await import("../app/api/sessions/route.ts");
const sessionRoute = await import("../app/api/sessions/[id]/route.ts");
const archiveRoute = await import("../app/api/sessions/[id]/archive/route.ts");
const { invalidateSessionListCache } = await import("./session-reader.ts");
const { closeHostLink } = await import("./hosts/hub.ts");

// ---------------------------------------------------------------- detection

/** Orca's own prompt, as its 2026-10 runner injects it (abridged after the reporting block). */
const ORCA_DISPATCH = [
  "You are working inside Orca, a multi-agent IDE. You are a dispatched worker.",
  "Your coordinator's terminal handle is: term_370d671b-cd14-4cc9-a01f-6a85b265bc09",
  "Your task ID is: task_e173f9cc5fcd",
  "",
  "The coordinator cannot see this terminal, so reach it with the `orca orchestration`",
  "commands below; a question or result left only in this terminal never gets to it.",
  "Don't post to Slack, GitHub, or other channels during the run; report through these commands.",
  "",
  "=== CLI COMMANDS ===",
  "",
  "```sh",
  "  orca orchestration send --from term_498f0f8f-1c74-4b08-a1bf-e7591f94d285 --type worker_done --subject \"<short status>\" --body \"<3-sentence summary>\" --task-id task_e173f9cc5fcd --dispatch-id ctx_3f2bf2edd31d --outcome succeeded",
  "```",
].join("\n");
const file = (name) => `<file name="M:\\Apps\\utility-server\\tmp\\orca\\${name}">\n`;

test("an orchestrator's order to a worker is recognised by its shape", () => {
  const orders = [
    // A coordinating agent's hand-written orders, bare or wrapped in the file they were read from.
    'Read tmp/orca/slice-c.md (path from D:/repo) and do what it says, start to finish. Another agent, "Main", coordinates and reads tmp/orca/slice-c-report.md when you are done.',
    'Read tmp/orca/review-c.md (path from M:/Apps/utility-server) and do what it says, start to finish. Another agent, "Main", reads your report file when you are done.',
    `${file("start-rb.md")}You work in \`M:/Apps/utility-server\`. Read \`tmp/orca/review-b.md\` and do what it says, start to finish. The agent "Main" reads your report file when you are done.\n\n</file>\n`,
    `${file("start-b-fixes.md")}You work in \`M:/Apps/utility-server\`, clean tree at \`0444272\`. Read \`tmp/orca/repo-brief.md\` first (its hard limits bind you), then \`tmp/orca/review-b-report.md\`: an independent review of the nightly download queue (tracker #5). Fix what follows. Work alone, no subagents.\n\n</file>\n`,
    // Work another agent wrote, with the coordinator's clause past the list's 4 KiB cap.
    `${file("start-c-fixes.md")}You continue slice C of \`plans/ratings-everywhere.md\` in \`M:/Apps/utility-server\`; the code is in the working tree, uncommitted, written by another agent. Read, in this order: \`tmp/orca/repo-brief.md\`, \`tmp/orca/slice-c.md\`, ${"then do exactly as the brief says and nothing else. ".repeat(90)}`,
    `${file("start-d.md")}You continue slice D (downloads page) in \`M:/Apps/utility-server\`. Read \`tmp/orca/slice-d.md\` and do what it says, start to finish. Work alone, no subagents. The agent "Main" reads your report file when you are done.\n\n</file>\n`,
    // Other openings, as long as the instruction hands over an order file.
    "Review tmp/orca/review-b.md and do what it says, start to finish. Work alone, no subagents.",
    "You are the reviewer for slice B. Read `tmp/orca/slice-b.md` and do what it says, start to finish.",
    // Orca's own dispatch prompt, bare and attachment-wrapped.
    ORCA_DISPATCH,
    `<attachment>\n${ORCA_DISPATCH}`,
    // A later Orca prompt without the known opener keeps the reporting block.
    `You are a dispatched worker.\nYour task ID is: task_9cf16133bcde\n\n  orca orchestration send --from term_6b4e9878-c20d-4cbc-a9a1-7b97df58f40c --type worker_done --subject "done" --body "..." --dispatch-id ctx_71ab0e5c3d9 --outcome succeeded`,
  ];
  for (const order of orders) assert.equal(looksLikeWorkerOrder(order.slice(0, 4096)), true, order.slice(0, 70));
});

test("a normal chat that merely mentions Orca, a report or another agent is not a worker order", () => {
  const chats = [
    "",
    "(no messages)",
    "I use agents mostly via orca or web interface. Orca supports terminals so worst case i fallback to that and dont get chatui",
    "btw another agent made some new commits so recheck the files",
    "Do a performance audit of the ui for the server. Your end goal is to make a plan and then execute it using glm 5.3 subagents and glm 5.3 flash for the small tasks.",
    'Can you write a prompt for a worker? Something like: Read tmp/orca/slice-c.md and do what it says, start to finish. Another agent, "Main", reads your report file when you are done.',
    `Explain what this prompt does:\n${file("start-d.md")}You work in \`M:/Apps/utility-server\`. Read \`tmp/orca/slice-d.md\` and do what it says, start to finish.`,
    "Please read tmp/orca/review-c.md and do what it says, start to finish.",
    "Read README.md and do what it says, start to finish.",
    "Read tmp/orca/notes.md and summarize it.",
    "Read, in this order: a.md, b.md, then write a summary.",
    "Read the report file when you are done with the refactor.",
    "Work alone on the parser: read tmp/orca/notes.md first, then fix the bug.",
    "Does tmp/orca/plan.md still apply? I want you to do what it says, start to finish.",
    "You work in `D:/repo`. Fix the bug in foo.ts, then tell me what was wrong.",
    "You continue to misunderstand: the bug is in the parser, not the reader.",
    'The agent "Main" reads your report file when you are done, right?',
    "What does worker_done mean for orca orchestration send? Is --dispatch-id required?",
    "User invoked the \"orchestration\" skill",
    // Pasting or quoting an order under the user's own words is not a worker order.
    `Why did this fail? ${ORCA_DISPATCH}`,
    'Why did this fail?\nYou are a dispatched worker.\nYour task ID is: task_9cf16133bcde\n\n  orca orchestration send --from term_6b4e9878-c20d-4cbc-a9a1-7b97df58f40c --type worker_done --subject "done" --body "..." --dispatch-id ctx_71ab0e5c3d9 --outcome succeeded',
    'Here is the order my agent gave me: Read tmp/orca/slice-c.md and do what it says, start to finish. Another agent, "Main", reads your report file when you are done.',
    "Read this and tell me if it makes sense: You work in `D:/repo`. Read `tmp/orca/review-b.md` and do what it says, start to finish.",
    "You are right about tmp/orca/plan.md; do what it says, start to finish.",
  ];
  for (const chat of chats) assert.equal(looksLikeWorkerOrder(chat), false, chat.slice(0, 70));
});

// ------------------------------------------------------------------- marks

test("parseSessionWorkerMarks keeps valid ids in order, once, and ignores everything else", () => {
  const marks = parseSessionWorkerMarks(JSON.stringify({ version: 1, workers: ["b", 7, " a ", "", "b", null, "c"], notWorkers: ["c", "d"] }));
  assert.deepEqual(marks, { workers: ["b", "a", "c"], notWorkers: ["c", "d"] });
  assert.deepEqual(parseSessionWorkerMarks("not json"), { workers: [], notWorkers: [] });
  assert.deepEqual(parseSessionWorkerMarks(JSON.stringify(["a"])), { workers: [], notWorkers: [] });
  assert.deepEqual(parseSessionWorkerMarks(JSON.stringify({ workers: "a", notWorkers: ["x"] })), { workers: [], notWorkers: ["x"] });
});

test("withSessionWorkerMarked marks a session and replaces its other mark", () => {
  const none = { workers: [], notWorkers: [] };
  const marked = withSessionWorkerMarked(none, "a", "worker");
  assert.deepEqual(marked, { workers: ["a"], notWorkers: [] });
  assert.equal(withSessionWorkerMarked(marked, "a", "worker"), marked, "the same mark again is the same object (no write)");
  assert.deepEqual(withSessionWorkerMarked(marked, "a", "not-worker"), { workers: [], notWorkers: ["a"] }, "the other mark replaces it");
  assert.deepEqual(withSessionWorkerMarked({ workers: ["a"], notWorkers: [] }, "zzz", "worker"), { workers: ["a", "zzz"], notWorkers: [] }, "a new mark is appended");
  // The lists never share an id, whatever the file held.
  assert.deepEqual(withSessionWorkerMarked({ workers: ["a"], notWorkers: ["a"] }, "a", "worker"), { workers: ["a"], notWorkers: [] });
});

test("restoreSessionWorkerMark undoes one failed toggle and keeps marks made meanwhile", () => {
  const before = { workers: ["a"], notWorkers: ["b"] };
  // A failed "not a worker" on a returns a to its old mark; c, marked meanwhile, stays.
  assert.deepEqual(restoreSessionWorkerMark({ workers: [], notWorkers: ["b", "a", "c"] }, before, "a"), { workers: ["a"], notWorkers: ["b", "c"] });
  // A failed first mark drops just that session.
  assert.deepEqual(restoreSessionWorkerMark({ workers: ["a", "x"], notWorkers: ["b"] }, before, "x"), before);
  assert.deepEqual(restoreSessionWorkerMark(before, before, "a"), before, "a mark that is already back stays put");
});

test("withSessionWorkerMarksMoved keeps both kinds of mark in place on a moved conversation", () => {
  const marks = { workers: ["a", "b"], notWorkers: ["c"] };
  assert.deepEqual(withSessionWorkerMarksMoved(marks, "a", "z"), { workers: ["z", "b"], notWorkers: ["c"] });
  assert.deepEqual(withSessionWorkerMarksMoved(marks, "c", "z"), { workers: ["a", "b"], notWorkers: ["z"] });
  assert.equal(withSessionWorkerMarksMoved(marks, "nope", "z"), marks, "an unmarked session leaves the marks alone");
  assert.equal(withSessionWorkerMarksMoved(marks, "a", "a"), marks);
  assert.deepEqual(withSessionWorkerMarksMoved(marks, "a", "c"), { workers: ["b"], notWorkers: ["c"] }, "an id already marked keeps its mark");
  assert.deepEqual(withSessionWorkerMarksMoved({ workers: ["a"], notWorkers: ["c"] }, "a", "c"), { workers: [], notWorkers: ["c"] });
});

test("withSessionWorkersUnmarked drops the given ids and keeps the object when none was marked", () => {
  const marks = { workers: ["a", "b"], notWorkers: ["c"] };
  assert.deepEqual(withSessionWorkersUnmarked(marks, ["b", "c", "zzz"]), { workers: ["a"], notWorkers: [] });
  assert.equal(withSessionWorkersUnmarked(marks, ["zzz"]), marks);
  assert.equal(sessionWorkerMarksEqual(marks, { workers: ["a", "b"], notWorkers: ["c"] }), true);
  assert.equal(sessionWorkerMarksEqual(marks, { workers: ["b", "a"], notWorkers: ["c"] }), false);
  assert.equal(sessionWorkerMarksEqual(marks, { workers: ["a", "b"], notWorkers: [] }), false);
});

test("sessionIsWorker lets the user's mark decide either way, else the first message", () => {
  const order = { id: "w", firstMessage: 'Read tmp/orca/review-c.md (path from M:/x) and do what it says, start to finish. Another agent, "Main", reads your report file when you are done.' };
  const chat = { id: "c", firstMessage: "fix the parser please" };
  const none = { workers: [], notWorkers: [] };
  assert.equal(sessionIsWorker(order, none), true);
  assert.equal(sessionIsWorker(chat, none), false);
  // A detected worker the user keeps listed.
  assert.equal(sessionIsWorker(order, { workers: [], notWorkers: ["w"] }), false);
  // A chat the user folds.
  assert.equal(sessionIsWorker(chat, { workers: ["c"], notWorkers: [] }), true);
  // A session the user marked both ways (a hand-edited file) stays listed.
  assert.equal(sessionIsWorker(chat, { workers: ["c"], notWorkers: ["c"] }), false);
});

test("partitionWorkerSessions moves workers to their row unless they must stay listed", () => {
  const sessions = ["chat", "w1", "w2", "w3"].map((id) => ({ id }));
  const workerIds = new Set(["w1", "w2", "w3", "gone"]);
  const { workers, rest } = partitionWorkerSessions(sessions, workerIds, new Set(["w2"]));
  assert.deepEqual(workers.map((session) => session.id), ["w1", "w3"]);
  assert.deepEqual(rest.map((session) => session.id), ["chat", "w2"]);
  assert.deepEqual(partitionWorkerSessions(sessions, new Set(), new Set()).rest, sessions);
});

// ------------------------------------------------------------------ server

/** A throwaway agent dir holding the given sessions (id → file name). */
async function withSessions(ids, run) {
  const agentDir = mkdtempSync(join(tmpdir(), "omp-web-session-workers-"));
  const projectDir = join(agentDir, "sessions", "-project");
  mkdirSync(projectDir, { recursive: true });
  const cwd = join(tmpdir(), "omp-web-missing-project");
  for (const [index, id] of ids.entries()) {
    const timestamp = `2026-01-0${index + 1}T00:00:00.000Z`;
    writeFileSync(join(projectDir, `${timestamp.replaceAll(":", "-")}_${id}.jsonl`), [
      JSON.stringify({ type: "session", version: 3, id, cwd, timestamp }),
      JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp, message: { role: "user", content: "hello" } }),
    ].join("\n") + "\n");
  }
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  invalidateSessionListCache();
  globalThis.__ompHostLists = undefined;
  await linkLocalDaemon();
  try {
    await run({ marksFile: join(agentDir, "omp-web", "session-workers.json") });
  } finally {
    closeHostLink("local");
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    invalidateSessionListCache();
    rmSync(agentDir, { recursive: true, force: true });
  }
}

// Host lists only hold valid session ids (lib/session-file-references-core.ts).
const ALPHA = "0a000000-0000-4000-8000-00000000000a";
const BETA = "0a000000-0000-4000-8000-00000000000b";
const GAMMA = "0a000000-0000-4000-8000-00000000000c";
const KEEP = "0a000000-0000-4000-8000-00000000000d";
const DOOMED = "0a000000-0000-4000-8000-00000000000e";
const SHELVED = "0a000000-0000-4000-8000-00000000000f";
const NO_SUCH_SESSION = "0a000000-0000-4000-8000-000000000010";

const patch = (id, body) => sessionRoute.PATCH(
  new Request(`http://localhost/api/sessions/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  { params: Promise.resolve({ id }) },
);
/** The list body, with the response's ETag under `etag`. */
const list = async () => {
  const res = await listRoute.GET(new Request("http://localhost/api/sessions"));
  return { etag: res.headers.get("etag"), ...await res.json() };
};

test("PATCH { worker } stores marks and the session list reports those of listed sessions", async () => {
  await withSessions([ALPHA, BETA, GAMMA], async ({ marksFile }) => {
    const before = await list();
    assert.deepEqual([before.workerSessionIds, before.notWorkerSessionIds], [[], []]);
    assert.equal((await patch(ALPHA, { worker: true })).status, 200);
    assert.deepEqual(await (await patch(GAMMA, { worker: false })).json(), { ok: true, worker: false });
    // The session need not be listed: a live one is marked before its file lands, a stale mark is clearable.
    assert.equal((await patch(NO_SUCH_SESSION, { worker: true })).status, 200);
    let body = await list();
    assert.notEqual(body.etag, before.etag, "a mark made on another device reaches the next poll");
    assert.deepEqual([body.workerSessionIds, body.notWorkerSessionIds], [[ALPHA], [GAMMA]], "unlisted marks are left out");
    assert.deepEqual(JSON.parse(readFileSync(marksFile, "utf8")), { version: 1, workers: [ALPHA, NO_SUCH_SESSION], notWorkers: [GAMMA] });

    // The other mark replaces the first.
    assert.equal((await patch(ALPHA, { worker: false })).status, 200);
    assert.equal((await patch(NO_SUCH_SESSION, { worker: false })).status, 200);
    body = await list();
    assert.deepEqual([body.workerSessionIds, body.notWorkerSessionIds], [[], [GAMMA, ALPHA]]);
    assert.deepEqual(JSON.parse(readFileSync(marksFile, "utf8")), { version: 1, workers: [], notWorkers: [GAMMA, ALPHA, NO_SUCH_SESSION] });
  });
});

test("PATCH rejects a bad worker mark without touching the mark file", async () => {
  await withSessions([ALPHA], async ({ marksFile }) => {
    const invalid = await patch(ALPHA, { worker: "yes" });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).code, "invalid_session_worker");
    const empty = await patch(ALPHA, {});
    assert.equal(empty.status, 400);
    assert.equal((await empty.json()).code, "session_name_required");
    assert.equal(existsSync(marksFile), false);
  });
});

test("PATCH { name, worker } renames and marks in one request", async () => {
  await withSessions([ALPHA], async () => {
    const res = await patch(ALPHA, { name: "Renamed", worker: true });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    const body = await list();
    assert.deepEqual(body.workerSessionIds, [ALPHA]);
    assert.equal(body.sessions.find((session) => session.id === ALPHA)?.name, "Renamed");
    // A pin-only answer keeps its shape.
    assert.deepEqual(await (await patch(ALPHA, { pinned: true })).json(), { ok: true, pinned: true });
  });
});

test("deleting or archiving a marked session drops its mark", async () => {
  await withSessions([KEEP, DOOMED, SHELVED], async ({ marksFile }) => {
    await patch(KEEP, { worker: true });
    await patch(DOOMED, { worker: false });
    await patch(SHELVED, { worker: true });

    const deleted = await sessionRoute.DELETE(new Request(`http://localhost/api/sessions/${DOOMED}`), { params: Promise.resolve({ id: DOOMED }) });
    assert.equal(deleted.status, 200);
    const archived = await archiveRoute.POST(new Request(`http://localhost/api/sessions/${SHELVED}/archive`, { method: "POST" }), { params: Promise.resolve({ id: SHELVED }) });
    assert.equal(archived.status, 200);

    assert.deepEqual(JSON.parse(readFileSync(marksFile, "utf8")), { version: 1, workers: [KEEP], notWorkers: [] });
    assert.deepEqual((await list()).workerSessionIds, [KEEP]);
  });
});

test("a session on a linked host is marked like a local one: marks live on the web server, not the daemon", async () => {
  await withSessions([ALPHA], async ({ marksFile }) => {
    const remote = await linkHost("Remote");
    remote.serve({ listSessions: () => [listedSession(BETA)] });
    assert.equal((await patch(BETA, { worker: true })).status, 200);
    assert.deepEqual((await list()).workerSessionIds, [BETA]);
    assert.deepEqual(JSON.parse(readFileSync(marksFile, "utf8")).workers, [BETA]);
    closeHostLink(remote.id);
  });
});

test("the registry marks, forgets and survives an unreadable file", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "omp-web-session-workers-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const file = join(agentDir, "omp-web", "session-workers.json");
    const stored = () => JSON.parse(readFileSync(file, "utf8"));
    setSessionWorkerMarked("a", "worker");
    assert.deepEqual(stored(), { version: 1, workers: ["a"], notWorkers: [] }, "the first mark creates the file");
    const written = readFileSync(file, "utf8");
    setSessionWorkerMarked("a", "worker");
    assert.equal(readFileSync(file, "utf8"), written, "the same mark again writes nothing");
    setSessionWorkerMarked("b", "not-worker");
    setSessionWorkerMarked("a", "not-worker");
    assert.deepEqual(stored(), { version: 1, workers: [], notWorkers: ["b", "a"] });
    forgetSessionWorkerMarks(["a", "zzz"]);
    assert.deepEqual(stored(), { version: 1, workers: [], notWorkers: ["b"] });
    writeFileSync(file, "{not json");
    assert.throws(() => setSessionWorkerMarked("a", "worker"), /not valid JSON/);
    forgetSessionWorkerMarks(["b"]);
    assert.equal(readFileSync(file, "utf8"), "{not json", "an unreadable file is left alone and fails nothing");
    rmSync(agentDir, { recursive: true, force: true });
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
});

test("a moved conversation keeps both kinds of worker mark", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "omp-web-session-workers-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const file = join(agentDir, "omp-web", "session-workers.json");
    const stored = () => JSON.parse(readFileSync(file, "utf8"));
    setSessionWorkerMarked("a", "not-worker");
    setSessionWorkerMarked("b", "worker");
    setSessionWorkerMarked("c", "not-worker");
    moveSessionWorkerMark("a", "x");
    moveSessionWorkerMark("b", "y");
    assert.deepEqual(stored(), { version: 1, workers: ["y"], notWorkers: ["x", "c"] });
    moveSessionWorkerMark("missing", "z");
    assert.deepEqual(stored(), { version: 1, workers: ["y"], notWorkers: ["x", "c"] }, "a move of an unmarked session leaves the marks alone");
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("a read failure other than a missing file aborts the update instead of overwriting the marks", () => {
  const agentDir = mkdtempSync(join(tmpdir(), "omp-web-session-workers-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const file = join(agentDir, "omp-web", "session-workers.json");
    mkdirSync(file, { recursive: true });
    assert.throws(() => setSessionWorkerMarked("a", "worker"));
    forgetSessionWorkerMarks(["a"]);
    moveSessionWorkerMark("a", "b");
    assert.ok(statSync(file).isDirectory(), "nothing is written over the unreadable path");
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("mark updates lock across processes, so two servers keep each other's marks", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "omp-web-session-workers-lock-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  mkdirSync(join(agentDir, "omp-web"), { recursive: true });
  const moduleUrl = pathToFileURL(join(import.meta.dir, "session-worker-registry.ts")).href;
  const lockPath = join(agentDir, "omp-web", "session-workers.lock.sqlite");
  const spawnChild = (source) => {
    const child = spawn(process.execPath, ["--eval", source], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    const exited = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`child exited ${code}`))));
    });
    return { child, exited };
  };
  try {
    // Another server holds the lock while this one marks a session: the update waits for it.
    const holder = spawnChild(`import { DatabaseSync } from "node:sqlite";
      const lock = new DatabaseSync(${JSON.stringify(lockPath)});
      lock.exec("PRAGMA busy_timeout = 5000");
      lock.exec("BEGIN IMMEDIATE");
      console.log("locked");
      await Bun.sleep(400);
      lock.exec("COMMIT");
      lock.close();`);
    try {
      await new Promise((resolve, reject) => {
        let out = "";
        holder.child.stdout.on("data", (chunk) => { out += chunk; if (out.includes("locked")) resolve(); });
        holder.exited.catch(reject);
      });
      const started = Date.now();
      setSessionWorkerMarked("a", "worker");
      assert.ok(Date.now() - started >= 200, "the mark waited for the other process to release the lock");
      assert.deepEqual(JSON.parse(readFileSync(join(agentDir, "omp-web", "session-workers.json"), "utf8")), { version: 1, workers: ["a"], notWorkers: [] });
      await holder.exited;
    } finally {
      if (holder.child.exitCode === null) holder.child.kill();
      await holder.exited.catch(() => {});
    }

    // Two servers marking different sessions at once keep both sets of marks.
    const marker = (ids) => `const { setSessionWorkerMarked } = await import(${JSON.stringify(moduleUrl)});
      for (const id of ${JSON.stringify(ids)}) setSessionWorkerMarked(id, "worker");`;
    const first = spawnChild(marker(["w1", "w2", "w3", "w4", "w5", "w6"]));
    const second = spawnChild(marker(["n1", "n2", "n3", "n4", "n5", "n6"]));
    await Promise.all([first.exited, second.exited]);
    const stored = JSON.parse(readFileSync(join(agentDir, "omp-web", "session-workers.json"), "utf8"));
    assert.deepEqual([...stored.workers].sort(), ["a", "n1", "n2", "n3", "n4", "n5", "n6", "w1", "w2", "w3", "w4", "w5", "w6"]);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(agentDir, { recursive: true, force: true });
  }
});
