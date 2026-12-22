import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  return import("./initial-navigation.ts");
}

test("uses cwd instead of session when both parameters are present", async () => {
  const { getInitialNavigation } = await loadSubject();
  const result = getInitialNavigation(new URLSearchParams({
    cwd: " /work/project ",
    session: "saved-session",
  }));

  assert.deepEqual(result, {
    requestedCwd: "/work/project",
    sessionId: null,
  });
});

test("restores session when cwd is absent", async () => {
  const { getInitialNavigation } = await loadSubject();

  assert.deepEqual(
    getInitialNavigation(new URLSearchParams({ session: "saved-session" })),
    { requestedCwd: null, sessionId: "saved-session" },
  );
});

test("restores the requested host when session IDs overlap", async () => {
  const { getInitialNavigation, initialSessionMatches } = await loadSubject();
  const navigation = getInitialNavigation(new URLSearchParams({ session: "shared-id", host: "worker-2" }));
  assert.deepEqual(navigation, { requestedCwd: null, sessionId: "shared-id", hostId: "worker-2" });
  assert.equal(initialSessionMatches({ id: "shared-id", hostId: "local" }, navigation), false);
  assert.equal(initialSessionMatches({ id: "shared-id", hostId: "worker-2" }, navigation), true);
});

test("selected session identity and URLs retain the host", async () => {
  const { sameSessionTarget, sessionNavigationUrl } = await loadSubject();
  assert.equal(sameSessionTarget(
    { id: "shared-id", hostId: "local" },
    { id: "shared-id", hostId: "worker-2" },
  ), false);
  assert.equal(sameSessionTarget(
    { id: "shared-id" },
    { id: "shared-id", hostId: "local" },
  ), true);
  assert.equal(sessionNavigationUrl({ id: "shared id", hostId: "worker 2" }), "?session=shared%20id&host=worker%202");
});

test("a child link restores only within the session it names", async () => {
  const { getInitialNavigation, sessionNavigationUrl } = await loadSubject();
  const query = new URLSearchParams(sessionNavigationUrl({ id: "shared", hostId: "remote" }, "Trace.Cache"));
  assert.deepEqual(getInitialNavigation(query), { requestedCwd: null, sessionId: "shared", hostId: "remote", subagentId: "Trace.Cache" });
  query.set("subagent", "../foreign");
  assert.equal(getInitialNavigation(query).subagentId, undefined);
  query.set("cwd", "/new");
  query.set("subagent", "Trace.Cache");
  assert.equal(getInitialNavigation(query).subagentId, undefined);
});

test("finds a session by host as well as copied id", async () => {
  const { findSessionTarget } = await loadSubject();
  const sessions = [
    { id: "shared-id", hostId: "local", name: "Local" },
    { id: "shared-id", hostId: "worker-2", name: "Remote" },
  ];
  assert.equal(findSessionTarget(sessions, { id: "shared-id", hostId: "worker-2" })?.name, "Remote");
  assert.equal(findSessionTarget(sessions, { id: "shared-id" })?.name, "Local");
});

test("treats an empty cwd as absent", async () => {
  const { getInitialNavigation } = await loadSubject();

  assert.deepEqual(
    getInitialNavigation(new URLSearchParams({ cwd: "  ", session: "saved-session" })),
    { requestedCwd: null, sessionId: "saved-session" },
  );
});

test("preserves a URL-encoded Windows path", async () => {
  const { getInitialNavigation } = await loadSubject();

  assert.deepEqual(
    getInitialNavigation(new URLSearchParams("cwd=C%3A%5CProjects%5Cpi-web")),
    { requestedCwd: "C:\\Projects\\pi-web", sessionId: null },
  );
});

test("a URL workspace retains its host instead of validating the same path locally", async () => {
  const { getInitialNavigation } = await loadSubject();
  const result = getInitialNavigation(new URLSearchParams({ cwd: "C:\\\\Projects\\\\remote", hostId: "remote-windows" }));
  assert.equal(result.hostId, "remote-windows");
  assert.equal(result.requestedCwd, "C:\\\\Projects\\\\remote");
});

// The installed app reopens its last session through the URL restore a session link takes.
function restoreEnv({ standalone = true, search = "", stored = undefined, pathname = "/", hash = "" } = {}) {
  const data = new Map(stored === undefined ? [] : [["ompweb.lastOpenedSession", stored]]);
  const replaced = [];
  return {
    replaced,
    data,
    env: {
      location: { search, pathname, hash },
      history: { state: { marker: 1 }, replaceState: (state, _title, url) => replaced.push({ state, url }) },
      localStorage: { getItem: (key) => data.get(key) ?? null },
      matchMedia: (query) => ({ matches: standalone && query === "(display-mode: standalone)" }),
    },
  };
}

test("an installed app with no session in its address puts the last opened one there", async () => {
  const { restoreLastOpenedSession, getInitialNavigation } = await loadSubject();
  const { env, replaced } = restoreEnv({ stored: JSON.stringify({ id: "s-1", hostId: "box" }) });
  assert.equal(restoreLastOpenedSession(env), true);
  assert.deepEqual(replaced, [{ state: { marker: 1 }, url: "/?session=s-1&host=box" }]);
  const navigation = getInitialNavigation(new URLSearchParams(replaced[0].url.slice(replaced[0].url.indexOf("?"))));
  assert.deepEqual(navigation, { requestedCwd: null, sessionId: "s-1", hostId: "box" }, "the app reads it as a session link");
});

test("the remembered session keeps other address parameters and the hash", async () => {
  const { restoreLastOpenedSession } = await loadSubject();
  const { env, replaced } = restoreEnv({ search: "?theme=dark", hash: "#top", stored: JSON.stringify({ id: "s 1", hostId: "local" }) });
  assert.equal(restoreLastOpenedSession(env), true);
  assert.equal(replaced[0].url, "/?theme=dark&session=s+1&host=local#top");
});

test("a browser tab never restores, whatever is remembered", async () => {
  const { restoreLastOpenedSession } = await loadSubject();
  const { env, replaced } = restoreEnv({ standalone: false, stored: JSON.stringify({ id: "s-1", hostId: "local" }) });
  assert.equal(restoreLastOpenedSession(env), false);
  assert.deepEqual(replaced, []);
});

test("an address that already names a session or a new chat wins over the remembered session", async () => {
  const { restoreLastOpenedSession } = await loadSubject();
  const stored = JSON.stringify({ id: "s-1", hostId: "local" });
  for (const search of ["?session=shared&host=local", "?cwd=%2Fwork", "?session=shared&subagent=a1"]) {
    const { env, replaced } = restoreEnv({ search, stored });
    assert.equal(restoreLastOpenedSession(env), false, search);
    assert.deepEqual(replaced, [], search);
  }
});

test("nothing remembered, or a malformed entry, leaves the address alone", async () => {
  const { restoreLastOpenedSession } = await loadSubject();
  for (const stored of [undefined, "", "not json", "null", "[]", JSON.stringify({ hostId: "local" }), JSON.stringify({ id: "" }), JSON.stringify({ id: 7 })]) {
    const { env, replaced } = restoreEnv({ stored });
    assert.equal(restoreLastOpenedSession(env), false, String(stored));
    assert.deepEqual(replaced, [], String(stored));
  }
});

test("a missing host in the remembered entry reads as this machine, and a throwing environment restores nothing", async () => {
  const { restoreLastOpenedSession } = await loadSubject();
  const { env, replaced } = restoreEnv({ stored: JSON.stringify({ id: "s-1" }) });
  assert.equal(restoreLastOpenedSession(env), true);
  assert.equal(replaced[0].url, "/?session=s-1&host=local");
  const broken = { ...restoreEnv({ stored: JSON.stringify({ id: "s-1" }) }).env, matchMedia: () => { throw new Error("no matchMedia"); } };
  assert.equal(restoreLastOpenedSession(broken), false);
});

test("remembering stores id and host, and forgetting removes only the matching entry", async () => {
  const { rememberLastOpenedSession, forgetLastOpenedSession, LAST_OPENED_SESSION_KEY } = await loadSubject();
  const data = new Map();
  const storage = { setItem: (key, value) => data.set(key, value), getItem: (key) => data.get(key) ?? null, removeItem: (key) => data.delete(key) };
  const installed = { localStorage: storage, matchMedia: () => ({ matches: true }) };
  rememberLastOpenedSession({ id: "s-1" }, installed);
  assert.deepEqual(JSON.parse(data.get(LAST_OPENED_SESSION_KEY)), { id: "s-1", hostId: "local" });
  rememberLastOpenedSession({ id: "s-2", hostId: "box" }, installed);
  assert.deepEqual(JSON.parse(data.get(LAST_OPENED_SESSION_KEY)), { id: "s-2", hostId: "box" });
  forgetLastOpenedSession({ id: "s-1" }, storage);
  assert.ok(data.has(LAST_OPENED_SESSION_KEY), "another session's entry stays");
  forgetLastOpenedSession({ id: "s-2", hostId: "box" }, storage);
  assert.equal(data.has(LAST_OPENED_SESSION_KEY), false);
  const refusing = { setItem() { throw new Error("quota"); }, getItem() { throw new Error("denied"); }, removeItem() { throw new Error("denied"); } };
  assert.doesNotThrow(() => rememberLastOpenedSession({ id: "s-3" }, { localStorage: refusing, matchMedia: installed.matchMedia }));
  assert.doesNotThrow(() => forgetLastOpenedSession({ id: "s-3" }, refusing));
});

test("a browser tab remembers nothing, so only the installed app's visits choose where it starts", async () => {
  const { rememberLastOpenedSession, LAST_OPENED_SESSION_KEY } = await loadSubject();
  const data = new Map();
  const localStorage = { setItem: (key, value) => data.set(key, value) };
  rememberLastOpenedSession({ id: "s-1" }, { localStorage, matchMedia: (query) => ({ matches: query !== "(display-mode: standalone)" }) });
  assert.equal(data.has(LAST_OPENED_SESSION_KEY), false);
  assert.doesNotThrow(() => rememberLastOpenedSession({ id: "s-1" }, { localStorage, matchMedia: () => { throw new Error("no matchMedia"); } }));
  assert.equal(data.size, 0);
});
