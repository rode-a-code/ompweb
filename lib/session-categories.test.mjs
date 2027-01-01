import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { linkLocalDaemon } from "./hosts/link-driver.test-helper.mjs";

const {
  DEFAULT_SESSION_CATEGORIES,
  activeCategoryFilter,
  filterByCategory,
  isCategoryLetter,
  parseSessionCategories,
  withCategoryChange,
  withSessionCategoriesForgotten,
  withSessionCategory,
  withSessionCategoryMoved,
} = await import("./session-categories.ts");
const { loadSessionCategories, moveSessionCategory, forgetSessionCategories, setSessionCategory } = await import("./session-category-registry.ts");
const store = await import("./session-category-store.ts");
const categoriesRoute = await import("../app/api/session-categories/route.ts");
const listRoute = await import("../app/api/sessions/route.ts");
const sessionRoute = await import("../app/api/sessions/[id]/route.ts");
const archiveRoute = await import("../app/api/sessions/[id]/archive/route.ts");
const { invalidateSessionListCache } = await import("./session-reader.ts");
const { closeHostLink } = await import("./hosts/hub.ts");

const DEFAULTS = { categories: DEFAULT_SESSION_CATEGORIES, sessions: {} };
const [PRODUCTIVE, SIDE, RESEARCH] = DEFAULT_SESSION_CATEGORIES;

test("a damaged or foreign category file yields the defaults, and bad entries are dropped", () => {
  for (const raw of ["", "{not json", "null", "[1]", '{"sessions":{"a":"side"}}']) assert.deepEqual(parseSessionCategories(raw), DEFAULTS, raw);
  const parsed = parseSessionCategories(JSON.stringify({
    categories: [
      SIDE,
      { ...SIDE, name: "Same id again" },
      { id: "long", name: "x".repeat(25), letter: "L", color: "red" },
      { id: "color", name: "Color", letter: "C", color: 16 },
      { id: "none", name: "Reserved", letter: "N", color: "red" },
      { id: "word", name: "Word", letter: "ABC", color: "red" },
    ],
    sessions: { a: "side", b: "long", c: 7, "": "side" },
  }));
  assert.deepEqual(parsed, { categories: [SIDE], sessions: { a: "side" } });
  // Deleting every category is a choice, not damage.
  assert.deepEqual(parseSessionCategories('{"categories":[]}'), { categories: [], sessions: {} });
});

test("a badge letter is one or two characters, or one emoji", () => {
  for (const letter of ["P", "ab", "é", "研", "🔥", "👨‍👩‍👧", "🇨🇿"]) assert.equal(isCategoryLetter(letter), true, letter);
  for (const letter of ["", "abc", "a ", "🔥🔥", "a🔥"]) assert.equal(isCategoryLetter(letter), false, letter);
});

test("assignments are set, cleared, moved, forgotten and cleared with their category", () => {
  const one = withSessionCategory(DEFAULTS, "a", "side");
  assert.deepEqual(one.sessions, { a: "side" });
  assert.equal(withSessionCategory(one, "a", "side"), one, "no change, no write");
  assert.deepEqual(withSessionCategory(one, "a", null).sessions, {});
  assert.equal(withSessionCategory(DEFAULTS, "a", null), DEFAULTS);

  assert.deepEqual(withSessionCategoryMoved(one, "a", "b").sessions, { b: "side" });
  const both = withSessionCategory(one, "b", "research");
  assert.deepEqual(withSessionCategoryMoved(both, "a", "b").sessions, { b: "research" }, "the new id keeps its own");
  assert.equal(withSessionCategoryMoved(one, "zzz", "b"), one);
  assert.deepEqual(withSessionCategoriesForgotten(both, ["a", "zzz"]).sessions, { b: "research" });
  assert.deepEqual(withCategoryChange(both, { op: "delete", id: "side" }).sessions, { b: "research" });
});

test("the filter keeps the chosen categories and the open session, and ignores deleted ones", () => {
  const data = { categories: DEFAULT_SESSION_CATEGORIES, sessions: { p: "productive", s: "side" } };
  const sessions = [{ id: "p" }, { id: "s" }, { id: "plain" }];
  const ids = (chosen, keep = null) => filterByCategory(sessions, data, activeCategoryFilter(chosen, data.categories), keep).map((session) => session.id);
  assert.deepEqual(ids(["side"]), ["s"]);
  assert.deepEqual(ids(["productive", "none"]), ["p", "plain"]);
  assert.deepEqual(ids(["side"], "p"), ["p", "s"]);
  assert.equal(activeCategoryFilter(["deleted"], data.categories), null);
  assert.equal(activeCategoryFilter([], data.categories), null);
});

// ------------------------------------------------------------------ server

/** A throwaway agent dir holding the given sessions. */
async function withSessions(ids, run) {
  const agentDir = mkdtempSync(join(tmpdir(), "omp-web-session-categories-"));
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
    await run({ file: join(agentDir, "omp-web", "session-categories.json") });
  } finally {
    closeHostLink("local");
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    invalidateSessionListCache();
    rmSync(agentDir, { recursive: true, force: true });
  }
}

const KEEP = "0a000000-0000-4000-8000-00000000000a";
const DOOMED = "0a000000-0000-4000-8000-00000000000b";
const SHELVED = "0a000000-0000-4000-8000-00000000000c";
const NO_SUCH_SESSION = "0a000000-0000-4000-8000-000000000010";

const patch = (id, body) => sessionRoute.PATCH(
  new Request(`http://localhost/api/sessions/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  { params: Promise.resolve({ id }) },
);
const edit = (body) => categoriesRoute.PATCH(new Request("http://localhost/api/session-categories", { method: "PATCH", body: typeof body === "string" ? body : JSON.stringify(body) }));
const list = async () => (await listRoute.GET(new Request("http://localhost/api/sessions"))).json();

test("PATCH { category } assigns and clears, and the session list carries both", async () => {
  await withSessions([KEEP], async ({ file }) => {
    assert.deepEqual((await list()).categories, DEFAULT_SESSION_CATEGORIES);
    assert.deepEqual(await (await patch(KEEP, { category: "side" })).json(), { ok: true, category: "side" });
    assert.deepEqual((await list()).sessionCategories, { [KEEP]: "side" });
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { version: 1, categories: DEFAULT_SESSION_CATEGORIES, sessions: { [KEEP]: "side" } });

    assert.equal((await patch(KEEP, { category: 3 })).status, 400);
    const gone = await patch(KEEP, { category: "gone" });
    assert.equal(gone.status, 409);
    assert.equal((await gone.json()).code, "unknown_session_category");
    assert.equal((await patch(NO_SUCH_SESSION, { category: "side" })).status, 404);
    assert.deepEqual((await list()).sessionCategories, { [KEEP]: "side" });

    assert.equal((await patch(KEEP, { category: null })).status, 200);
    assert.deepEqual((await list()).sessionCategories, {});
  });
});

test("PATCH edits one category at a time and clears a deleted one from its sessions", async () => {
  await withSessions([KEEP, DOOMED], async ({ file }) => {
    for (const body of [{}, { op: "add", category: { ...SIDE, color: "#fff" } }, { op: "update", id: "side", name: "" }, { op: "update", id: "side", color: "black" }, { op: "move", id: "side", delta: 2 }, "{bad"]) {
      assert.equal((await edit(body)).status, 400, JSON.stringify(body));
    }
    assert.equal(existsSync(file), false);

    await patch(KEEP, { category: "side" });
    await patch(DOOMED, { category: "research" });
    await edit({ op: "update", id: "research", name: "Reading", letter: "📚", color: "teal" });
    await edit({ op: "move", id: "research", delta: -1 });
    const saved = await edit({ op: "delete", id: "side" });
    const expected = { categories: [PRODUCTIVE, { ...RESEARCH, name: "Reading", letter: "📚", color: "teal" }], sessions: { [DOOMED]: "research" } };
    assert.deepEqual(await saved.json(), expected);
    assert.deepEqual(await (await categoriesRoute.GET(new Request("http://localhost/api/session-categories"))).json(), expected);

    // Deleted elsewhere: there is nothing left to edit, but deleting again is fine.
    const gone = await edit({ op: "update", id: "side", name: "Back" });
    assert.equal(gone.status, 409);
    assert.equal((await gone.json()).code, "unknown_session_category");
    assert.equal((await edit({ op: "delete", id: "side" })).status, 200);
    for (let index = 0; index < 10; index += 1) assert.equal((await edit({ op: "add", category: { ...SIDE, id: `c${index}` } })).status, 200);
    assert.equal((await (await edit({ op: "add", category: { ...SIDE, id: "c10" } })).json()).code, "session_categories_full");
  });
});

/** The browser store talking to the real route and file. */
async function withStore(run) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => (init?.method === "PATCH" ? categoriesRoute.PATCH(new Request(new URL(url, "http://localhost"), init)) : categoriesRoute.GET(new Request(new URL(url, "http://localhost"))));
  store.resetSessionCategoryStoreForTests();
  try {
    await withSessions([KEEP], run);
  } finally {
    globalThis.fetch = realFetch;
    store.resetSessionCategoryStoreForTests();
  }
}

test("a tab with an old list renames one category without removing those added elsewhere", async () => {
  await withStore(async () => {
    // This tab read the list, then another device added a category and used it.
    await store.fetchSessionCategories();
    const added = { id: "errands", name: "Errands", letter: "E", color: "red" };
    await edit({ op: "add", category: added });
    await patch(KEEP, { category: "errands" });

    assert.equal(await store.changeSessionCategories({ op: "update", id: "side", name: "Weekend" }), true);
    const expected = { categories: [PRODUCTIVE, { ...SIDE, name: "Weekend" }, RESEARCH, added], sessions: { [KEEP]: "errands" } };
    assert.deepEqual(loadSessionCategories(), expected);
    assert.deepEqual(store.readSessionCategories(), expected, "and now shows them");
  });
});

test("when queued changes all fail, what shows is what the server holds", async () => {
  await withStore(async () => {
    store.publishServerSessionCategories({ categories: DEFAULT_SESSION_CATEGORIES, sessions: { a: "productive" } }, store.sessionCategoriesRevision());
    globalThis.fetch = async () => new Response("{}", { status: 500 });
    const writes = [store.assignSessionCategory("a", "side"), store.assignSessionCategory("a", "research")];
    assert.deepEqual(store.readSessionCategories().sessions, { a: "research" });
    assert.deepEqual(await Promise.all(writes), [false, false]);
    assert.deepEqual(store.readSessionCategories().sessions, { a: "productive" });
  });
});

test("a write that gets no answer is given up and the next one goes out", async () => {
  await withStore(async () => {
    const realSetTimeout = globalThis.setTimeout;
    let calls = 0;
    globalThis.fetch = (url, init) => {
      calls += 1;
      if (calls > 1) return Promise.resolve(Response.json({ ok: true }));
      return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
    };
    // The store's own deadline, without the wait.
    globalThis.setTimeout = (run, ms, ...rest) => realSetTimeout(run, ms === 15_000 ? 5 : ms, ...rest);
    try {
      const writes = [store.assignSessionCategory("a", "side"), store.assignSessionCategory("b", "research")];
      assert.deepEqual(await Promise.all(writes), [false, true]);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    assert.deepEqual(store.readSessionCategories().sessions, {});
  });
});

test("another version's colors and fields survive a write; a file this one cannot read in full is left alone", async () => {
  await withSessions([KEEP], async ({ file }) => {
    const foreign = { ...SIDE, color: "ultraviolet", icon: "moon" };
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, JSON.stringify({ version: 2, order: "manual", categories: [foreign], sessions: {} }));
    assert.equal((await patch(KEEP, { category: "side" })).status, 200);
    await edit({ op: "update", id: "side", name: "Spare" });
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { version: 2, order: "manual", categories: [{ ...foreign, name: "Spare" }], sessions: { [KEEP]: "side" } });

    for (const raw of ["{}", JSON.stringify({ categories: [SIDE, { ...RESEARCH, letter: "long" }] }), JSON.stringify({ categories: [SIDE], sessions: { a: ["side"] } })]) {
      writeFileSync(file, raw);
      assert.throws(() => setSessionCategory("a", "side"), /cannot read/, raw);
      assert.equal(readFileSync(file, "utf8"), raw);
    }
  });
});

test("deleting or archiving a session forgets its category", async () => {
  await withSessions([KEEP, DOOMED, SHELVED], async ({ file }) => {
    for (const id of [KEEP, DOOMED, SHELVED]) await patch(id, { category: "side" });
    assert.equal((await sessionRoute.DELETE(new Request(`http://localhost/api/sessions/${DOOMED}`), { params: Promise.resolve({ id: DOOMED }) })).status, 200);
    assert.equal((await archiveRoute.POST(new Request(`http://localhost/api/sessions/${SHELVED}/archive`, { method: "POST" }), { params: Promise.resolve({ id: SHELVED }) })).status, 200);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).sessions, { [KEEP]: "side" });
  });
});

test("the registry follows a moved conversation and never overwrites a file it cannot read", () => {
  const agentDir = mkdtempSync(join(tmpdir(), "omp-web-session-categories-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const file = join(agentDir, "omp-web", "session-categories.json");
    assert.deepEqual(loadSessionCategories(), DEFAULTS);
    setSessionCategory("a", "side");
    moveSessionCategory("a", "b");
    assert.deepEqual(loadSessionCategories().sessions, { b: "side" });
    writeFileSync(file, "{not json");
    assert.throws(() => setSessionCategory("a", "side"), /not valid JSON/);
    forgetSessionCategories(["b"]);
    assert.equal(readFileSync(file, "utf8"), "{not json");
    assert.deepEqual(loadSessionCategories(), DEFAULTS);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(agentDir, { recursive: true, force: true });
  }
});
