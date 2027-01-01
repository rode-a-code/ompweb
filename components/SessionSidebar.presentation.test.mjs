import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import React from "react";
import test from "node:test";
const { act, render, cleanup, fireEvent, screen, waitFor } = await import("@testing-library/react/pure.js");
const { SessionSidebar } = await import("./SessionSidebar.tsx");
const { ProjectRow } = await import("./SessionSidebar-rows.tsx");
const { toast } = await import("./ui/toast.tsx");
const { translate } = await import("../lib/i18n/index.tsx");

// The event-stream transport keeps the first worker it was given for the whole file.
const workers = [];
class FakeWorker {
  posted = [];
  constructor() { workers.push(this); }
  postMessage(message) { this.posted.push(message); }
}

test("failed workspace rename is reported without an unhandled rejection; failed launch save stays open", async () => {
  const original = { fetch: globalThis.fetch, Worker: globalThis.Worker, SharedWorker: globalThis.SharedWorker, matchMedia: window.matchMedia, error: toast.error };
  const errors = [];
  const writes = [];
  globalThis.Worker = FakeWorker;
  globalThis.SharedWorker = undefined;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  toast.error = (message) => { errors.push(message); };
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/projects") {
      if (init.method === "PATCH") {
        writes.push(JSON.parse(init.body));
        return Response.json({ error: "Workspace update refused", code: "workspace_write_refused" }, { status: 400 });
      }
      return Response.json({ projects: [{ path: "/workspace", launchConfig: { profile: "work" } }] });
    }
    if (url.pathname === "/api/sessions") return Response.json({ sessions: [] });
    return Response.json({});
  };
  try {
    render(React.createElement(SessionSidebar, {
      selectedSessionId: null, selectedCwd: "/workspace", skipInitialProjectSelection: true,
      onSelectSession() {}, addProjectOpen: false, setAddProjectOpen() {}, usageVisible: false,
    }));
    await waitFor(() => assert.ok(screen.getByTitle("/workspace")));
    fireEvent.click(screen.getByRole("button", { name: translate("commandPalette.actions") }));
    fireEvent.click(screen.getByRole("menuitem", { name: translate("projects.nameAlias") }));
    const alias = screen.getByRole("textbox", { name: translate("projects.aliasPrompt") });
    fireEvent.change(alias, { target: { value: "New name" } });
    fireEvent.keyDown(alias, { key: "Enter" });
    await waitFor(() => assert.deepEqual(errors, ["Workspace update refused"]));
    assert.equal(writes[0].alias, "New name");
    assert.ok(screen.getByTitle("/workspace"), "the failed rename does not replace the displayed workspace");

    fireEvent.click(screen.getByRole("button", { name: translate("commandPalette.actions") }));
    fireEvent.click(screen.getByRole("menuitem", { name: translate("sessionSidebar.editLaunchConfig") }));
    fireEvent.click(screen.getByRole("button", { name: translate("projectLaunchConfig.save") }));
    await waitFor(() => assert.equal(errors.length, 2));
    assert.equal(writes[1].launchConfig.profile, "work");
    await waitFor(() => assert.equal(screen.getByRole("alert").textContent, "Workspace update refused"));
    assert.ok(screen.getByRole("button", { name: translate("projectLaunchConfig.save") }), "the dialog remains open for correction or retry");
  } finally {
    cleanup();
    globalThis.fetch = original.fetch;
    globalThis.Worker = original.Worker;
    globalThis.SharedWorker = original.SharedWorker;
    window.matchMedia = original.matchMedia;
    toast.error = original.error;
  }
});

test("a pinned project row names its node; other rows carry no node label", () => {
  const noop = () => {};
  const row = (extra) => React.createElement(ProjectRow, {
    project: { path: "/srv/app", hostId: "h1" }, isActive: false, isExpanded: false, activity: undefined, tree: [], hiddenCount: 0,
    selectedSessionId: null, runningSessionIds: new Set(), unreadSessionIds: new Set(), exitedSessions: new Map(), relativeTimeNow: 0,
    onActivate: noop, onToggleExpand: noop, onRemoveProject: noop, onEditLaunchConfig: noop, onUpdatePresentation: noop,
    onDragProjectChange: noop, onDropProject: noop, onMoveProject: noop, sorted: false, onTogglePin: noop, isDragTarget: false,
    removeBusy: false, onSelectSession: noop, ...extra,
  });
  try {
    render(row({ node: { label: "Build box" } }));
    const button = screen.getByRole("button", { name: new RegExp(translate("hosts.onNode", { node: "Build box" })) });
    assert.equal(button.getAttribute("aria-describedby"), null, "an online node adds no description");
    assert.equal(screen.getByText("Build box").getAttribute("title"), translate("hosts.onNode", { node: "Build box" }));
    cleanup();
    const { container } = render(row({ node: { label: "Build box", statusText: "offline", unavailableReason: "Build box is offline." } }));
    const offline = screen.getByRole("button", { name: /On Build box/ });
    assert.equal(container.querySelector(`[id="${offline.getAttribute("aria-describedby")}"]`)?.textContent, "Build box is offline.");
    assert.ok(offline.getAttribute("title").endsWith("Build box is offline."));
    assert.equal(container.querySelector("section").style.opacity, "0.55");
    assert.ok(container.textContent.includes("Build box · offline"));
    cleanup();
    render(row({}));
    assert.equal(screen.queryByText("Build box"), null);
  } finally {
    cleanup();
  }
});

test("the sidebar orders a cluster's pool projects and its members' projects as one list, and marks an offline node", async () => {
  const original = { fetch: globalThis.fetch, Worker: globalThis.Worker, SharedWorker: globalThis.SharedWorker, matchMedia: window.matchMedia };
  globalThis.Worker = FakeWorker;
  globalThis.SharedWorker = undefined;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const hostRows = [
    { id: "local", label: "", status: "online" },
    { id: "h1", label: "Build box", status: "offline", hostVersion: null, serverVersion: 9 },
  ];
  const pools = [{ id: "cluster", label: "Cluster", enabled: true, members: [{ hostId: "local" }, { hostId: "h1" }], projects: [] }];
  const writes = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/hosts") return Response.json({ hosts: hostRows, pools });
    if (url.pathname === "/api/projects" && init.method === "PATCH") {
      const body = JSON.parse(init.body);
      writes.push(body);
      // The first store refuses: the others are still written.
      return body.poolId ? Response.json({ error: "Pool registry unavailable" }, { status: 503 }) : Response.json({ projects: [] });
    }
    if (url.pathname === "/api/projects") {
      return Response.json({ projects: [
        { path: "/a", hostId: "h1", sortOrder: 2 },
        { path: "/l", hostId: "local", sortOrder: 0 },
        { path: "pool:cluster:x", poolId: "cluster", projectId: "x", name: "shared", origin: "git@example.com:o/shared.git", sortOrder: 1 },
      ] });
    }
    if (url.pathname === "/api/sessions") return Response.json({ sessions: [] });
    return Response.json({});
  };
  try {
    const { container } = render(React.createElement(SessionSidebar, {
      selectedSessionId: null, skipInitialProjectSelection: true,
      onSelectSession() {}, addProjectOpen: false, setAddProjectOpen() {}, usageVisible: false,
    }));
    await waitFor(() => assert.equal(container.querySelectorAll(".sidebar-project-identity").length, 3));
    const names = [...container.querySelectorAll(".sidebar-project-identity")].map((button) => button.textContent);
    // Manual order across the pool's registry and each member's: no store goes first.
    assert.deepEqual(names.map((name) => name[0]), ["l", "s", "a"], names.join(" | "));
    const pinned = screen.getByRole("button", { name: /On Build box/ });
    assert.ok(pinned.textContent.includes(translate("hostsConfig.statusOffline")), "an offline node shows its status");
    const reason = container.querySelector(`[id="${pinned.getAttribute("aria-describedby")}"]`);
    assert.ok(reason?.textContent.includes("Build box"), "the button is described by the unavailable reason");
    assert.ok(screen.queryByRole("button", { name: /On This machine/ }), "this machine's pinned project names its node");

    // Moving this machine's project below the pool's one writes the moved positions, one batch per store; the
    // offline member's project keeps its position, so its store gets no request.
    const errors = [];
    const originalError = toast.error;
    toast.error = (message) => { errors.push(message); };
    try {
      fireEvent.click(container.querySelectorAll(`[aria-label="${translate("commandPalette.actions")}"]`)[0]);
      fireEvent.click(await screen.findByRole("menuitem", { name: translate("projects.moveDown") }));
      await waitFor(() => assert.equal(errors.length, 1));
      assert.deepEqual(errors, [translate("projects.reorderFailed")]);
      assert.deepEqual(writes, [
        { poolId: "cluster", updates: [{ projectId: "x", sortOrder: 0 }] },
        { updates: [{ cwd: "/l", sortOrder: 1 }] },
      ]);
      // Moving the offline member's own project would change its store: refused before anything is written.
      fireEvent.click(container.querySelectorAll(`[aria-label="${translate("commandPalette.actions")}"]`)[2]);
      fireEvent.click(await screen.findByRole("menuitem", { name: translate("projects.moveUp") }));
      await waitFor(() => assert.equal(errors.length, 2));
      assert.match(errors[1], /Build box/);
      assert.equal(writes.length, 2, "nothing written for a move that needs an offline member");
    } finally {
      toast.error = originalError;
    }
  } finally {
    cleanup();
    globalThis.fetch = original.fetch;
    globalThis.Worker = original.Worker;
    globalThis.SharedWorker = original.SharedWorker;
    window.matchMedia = original.matchMedia;
  }
});

test("workspace pins lead in every sort mode, and Move and drag stay within one pin state", async () => {
  const original = { fetch: globalThis.fetch, Worker: globalThis.Worker, SharedWorker: globalThis.SharedWorker, matchMedia: window.matchMedia };
  globalThis.Worker = FakeWorker;
  globalThis.SharedWorker = undefined;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const writes = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/projects" && init.method === "PATCH") {
      writes.push(JSON.parse(init.body));
      return Response.json({ projects: [] });
    }
    if (url.pathname === "/api/projects") {
      return Response.json({ projects: [
        { path: "/w/a", alias: "a", sortOrder: 0 },
        { path: "/w/p1", alias: "p1", sortOrder: 1, pinOrder: 0 },
        { path: "/w/b", alias: "b", sortOrder: 2 },
        { path: "/w/p2", alias: "p2", sortOrder: 3, pinOrder: 1 },
      ] });
    }
    if (url.pathname === "/api/sessions") return Response.json({ sessions: [] });
    return Response.json({});
  };
  const props = { selectedSessionId: null, skipInitialProjectSelection: true, onSelectSession() {}, addProjectOpen: false, setAddProjectOpen() {}, usageVisible: false };
  const headers = () => [...document.querySelectorAll(".sidebar-project-header")];
  const names = () => headers().map((header) => header.querySelector(".sidebar-project-identity").textContent);
  const header = (name) => headers()[names().indexOf(name)];
  const openMenu = (name) => fireEvent.click(header(name).querySelector(`[aria-label="${translate("commandPalette.actions")}"]`));
  // A write holds the next one back until the reloaded list arrived.
  const written = async (count) => {
    await waitFor(() => assert.equal(writes.length, count));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  };
  const dataTransfer = { types: [], setData() {} };
  const drag = (from, to) => {
    fireEvent.dragStart(header(from), { dataTransfer });
    fireEvent.drop(header(to), { dataTransfer });
    fireEvent.dragEnd(header(from), { dataTransfer });
  };
  const unpinnedOrder = { updates: [{ cwd: "/w/b", sortOrder: 0 }, { cwd: "/w/a", sortOrder: 2 }] };
  const pinnedOrder = { updates: [{ cwd: "/w/p2", pinOrder: 0 }, { cwd: "/w/p1", pinOrder: 1 }] };
  try {
    render(React.createElement(SessionSidebar, props));
    await waitFor(() => assert.deepEqual(names(), ["p1", "p2", "a", "b"]));

    openMenu("a");
    fireEvent.click(await screen.findByRole("menuitem", { name: translate("projects.moveDown") }));
    await written(1);
    assert.deepEqual(writes[0], unpinnedOrder, "numbered over the whole group, pinned rows keeping their slots");

    openMenu("p1");
    fireEvent.click(await screen.findByRole("menuitem", { name: translate("projects.moveDown") }));
    await written(2);
    assert.deepEqual(writes[1], pinnedOrder);

    drag("p1", "a");
    drag("a", "p1");
    drag("b", "a");
    await written(3);
    assert.deepEqual(writes[2], unpinnedOrder, "drops across pin states write nothing");

    drag("p1", "p2");
    await written(4);
    assert.deepEqual(writes[3], pinnedOrder);

    fireEvent.click(screen.getByRole("button", { name: translate("projects.pin", { name: "a" }) }));
    await written(5);
    assert.deepEqual(writes[4], { cwd: "/w/a", pinOrder: 2 });
    cleanup();

    localStorage.setItem("omp-web:project-sort", "alphabetical");
    render(React.createElement(SessionSidebar, props));
    await waitFor(() => assert.deepEqual(names(), ["p1", "p2", "a", "b"]));
    assert.equal(header("a").getAttribute("draggable"), "false", "unpinned rows follow the sort");
    assert.equal(header("p1").getAttribute("draggable"), "true");
    openMenu("a");
    await screen.findByRole("menuitem", { name: translate("projects.editAlias") });
    assert.equal(screen.queryByRole("menuitem", { name: translate("projects.moveUp") }), null);
  } finally {
    cleanup();
    localStorage.clear();
    globalThis.fetch = original.fetch;
    globalThis.Worker = original.Worker;
    globalThis.SharedWorker = original.SharedWorker;
    window.matchMedia = original.matchMedia;
  }
});

test("a workspace pin shows before the server answered, a second pin is not dropped meanwhile, and a refused one goes back", async () => {
  const original = { fetch: globalThis.fetch, Worker: globalThis.Worker, SharedWorker: globalThis.SharedWorker, matchMedia: window.matchMedia, error: toast.error };
  globalThis.Worker = FakeWorker;
  globalThis.SharedWorker = undefined;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const errors = [];
  toast.error = (message) => { errors.push(message); };
  const stored = new Map([["/w/a", undefined], ["/w/b", undefined], ["/w/c", undefined]]);
  const held = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/projects" && init.method === "PATCH") {
      const body = JSON.parse(init.body);
      return new Promise((resolve) => held.push({
        body,
        accept: () => { stored.set(body.cwd, body.pinOrder ?? undefined); resolve(Response.json({ projects: [] })); },
        refuse: () => resolve(Response.json({ error: "Workspace update refused" }, { status: 400 })),
      }));
    }
    if (url.pathname === "/api/projects") {
      return Response.json({ projects: [...stored].map(([path, pinOrder], sortOrder) => ({ path, alias: path.slice(3), sortOrder, pinOrder })) });
    }
    if (url.pathname === "/api/sessions") return Response.json({ sessions: [] });
    return Response.json({});
  };
  const names = () => [...document.querySelectorAll(".sidebar-project-header .sidebar-project-identity")].map((node) => node.textContent);
  const pin = (name) => fireEvent.click(screen.getByRole("button", { name: translate("projects.pin", { name }) }));
  try {
    render(React.createElement(SessionSidebar, { selectedSessionId: null, skipInitialProjectSelection: true, onSelectSession() {}, addProjectOpen: false, setAddProjectOpen() {}, usageVisible: false }));
    await waitFor(() => assert.deepEqual(names(), ["a", "b", "c"]));

    pin("c");
    assert.deepEqual(names(), ["c", "a", "b"], "shown while the write is unanswered");
    pin("b");
    assert.deepEqual(names(), ["c", "b", "a"]);
    await waitFor(() => assert.equal(held.length, 1, "the second write waits for the first"));
    await act(async () => { held[0].accept(); });
    await waitFor(() => assert.equal(held.length, 2));
    assert.deepEqual(held[1].body, { cwd: "/w/b", pinOrder: 1 });
    await act(async () => { held[1].refuse(); });
    await waitFor(() => assert.deepEqual(names(), ["c", "a", "b"]));
    assert.deepEqual(errors, ["Workspace update refused"]);
  } finally {
    cleanup();
    localStorage.clear();
    toast.error = original.error;
    globalThis.fetch = original.fetch;
    globalThis.Worker = original.Worker;
    globalThis.SharedWorker = original.SharedWorker;
    window.matchMedia = original.matchMedia;
  }
});

test("a session of an offline host opens from its row, so its saved copy can be read", async () => {
  const original = { fetch: globalThis.fetch, Worker: globalThis.Worker, SharedWorker: globalThis.SharedWorker, matchMedia: window.matchMedia };
  globalThis.Worker = FakeWorker;
  globalThis.SharedWorker = undefined;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const far = { id: "far", hostId: "h1", cwd: "/srv/app", path: "/srv/app/far.jsonl", name: "far chat", created: "2026-01-01T00:00:00.000Z", modified: "2026-01-01T00:00:00.000Z", messageCount: 1, firstMessage: "q" };
  globalThis.fetch = async (input) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/hosts") return Response.json({ hosts: [{ id: "local", label: "", status: "online" }, { id: "h1", label: "Build box", status: "offline" }], pools: [] });
    if (url.pathname === "/api/projects") return Response.json({ projects: [{ path: "/srv/app", hostId: "h1" }] });
    if (url.pathname === "/api/sessions") return Response.json({ sessions: [far], pinnedSessionIds: ["far"] });
    return Response.json({});
  };
  const opened = [];
  try {
    const { container } = render(React.createElement(SessionSidebar, {
      selectedSessionId: null, skipInitialProjectSelection: true,
      onSelectSession: (session) => opened.push(session.id), addProjectOpen: false, setAddProjectOpen() {}, usageVisible: false,
    }));
    const row = await waitFor(() => {
      const button = container.querySelector(".sidebar-pinned-sessions .session-item-button");
      assert.ok(button);
      return button;
    });
    await waitFor(() => assert.ok(container.textContent.includes(translate("hostsConfig.statusOffline")), "the host is known to be offline"));
    fireEvent.click(row);
    assert.deepEqual(opened, ["far"]);
  } finally {
    cleanup();
    localStorage.clear();
    globalThis.fetch = original.fetch;
    globalThis.Worker = original.Worker;
    globalThis.SharedWorker = original.SharedWorker;
    window.matchMedia = original.matchMedia;
  }
});

test("the sidebar refetches its projects and sessions when the loaded pools change, not on their first load or an unchanged frame", async () => {
  const original = { fetch: globalThis.fetch, Worker: globalThis.Worker, SharedWorker: globalThis.SharedWorker, matchMedia: window.matchMedia };
  globalThis.Worker = FakeWorker;
  globalThis.SharedWorker = undefined;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  // The remote host stays offline: nothing comes online, which refetches on its own.
  const hosts = [{ id: "local", label: "", status: "online" }, { id: "h1", label: "Build box", status: "offline", hostVersion: null, serverVersion: 9 }];
  const cluster = (...hostIds) => [{ id: "cluster", label: "Cluster", enabled: true, members: hostIds.map((hostId) => ({ hostId })), projects: [] }];
  let projectLoads = 0;
  let sessionLoads = 0;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/hosts") return Response.json({ hosts, pools: cluster("local") });
    if (url.pathname === "/api/projects") {
      projectLoads++;
      return Response.json({ projects: [] });
    }
    if (url.pathname === "/api/sessions") {
      sessionLoads++;
      return Response.json({ sessions: [] });
    }
    return Response.json({});
  };
  try {
    render(React.createElement(SessionSidebar, {
      selectedSessionId: null, skipInitialProjectSelection: true,
      onSelectSession() {}, addProjectOpen: false, setAddProjectOpen() {}, usageVisible: false,
    }));
    await screen.findByRole("region", { name: "Cluster" });
    assert.equal(projectLoads, 1, "loading the pools does not fetch the projects again");
    const { id } = workers[0].posted.findLast((message) => message.op === "open" && message.channel.kind === "hosts");
    const frame = (pools) => act(() => workers[0].onmessage({ data: { id, type: "message", data: JSON.stringify({ hosts, pools }) } }));
    const sessionsBefore = sessionLoads;
    frame(cluster("local"));
    assert.equal(projectLoads, 1, "a frame with the same pools");
    assert.equal(sessionLoads, sessionsBefore, "a frame with the same pools");
    // The server tags sessions with the cluster's bindings: they move to the new projects only when fetched again.
    frame(cluster("local", "h1"));
    assert.equal(projectLoads, 2, "a host joined");
    assert.equal(sessionLoads, sessionsBefore + 1, "a host joined");
  } finally {
    cleanup();
    globalThis.fetch = original.fetch;
    globalThis.Worker = original.Worker;
    globalThis.SharedWorker = original.SharedWorker;
    window.matchMedia = original.matchMedia;
  }
});

test("the Sessions view lists every workspace's sessions by last run, pinned ones on top, and is remembered", async () => {
  const originalFetch = globalThis.fetch;
  const at = (day) => `2026-01-0${day}T00:00:00.000Z`;
  const session = (id, cwd, day) => ({ id, cwd, name: id, path: `${cwd}/${id}.jsonl`, created: at(1), modified: at(day), messageCount: 1, firstMessage: id });
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === "/api/projects") return Response.json({ projects: [{ path: "/w/a" }, { path: "/w/b", alias: "Bee" }] });
    if (url === "/api/sessions") return Response.json({ sessions: [session("old", "/w/a", 2), session("newest", "/w/b", 5), session("middle", "/w/a", 4), session("kept", "/w/b", 1)], pinnedSessionIds: ["kept"] });
    return Response.json({});
  };
  const props = { selectedSessionId: null, skipInitialProjectSelection: true, onSelectSession() {}, addProjectOpen: false, setAddProjectOpen() {}, usageVisible: false };
  const rows = (selector) => [...document.querySelectorAll(`${selector} .session-item-button`)].map((row) => row.textContent);
  try {
    const { container, unmount } = render(React.createElement(SessionSidebar, props));
    await waitFor(() => assert.equal(container.querySelectorAll(".sidebar-project-header").length, 3));
    fireEvent.click(screen.getByRole("button", { name: "Sessions" }));
    const order = () => rows(".sidebar-recent-sessions").map((text) => ["newest", "middle", "old", "kept"].find((name) => text.startsWith(name)));
    assert.deepEqual(order(), ["newest", "middle", "old"]);
    assert.ok(rows(".sidebar-recent-sessions")[0].includes("Bee"), "a row names its workspace");
    assert.ok(rows(".sidebar-pinned-sessions")[0].startsWith("kept"));
    unmount();
    render(React.createElement(SessionSidebar, props));
    await waitFor(() => assert.deepEqual(order(), ["newest", "middle", "old"]));
  } finally {
    cleanup();
    localStorage.clear();
    globalThis.fetch = originalFetch;
  }
});
