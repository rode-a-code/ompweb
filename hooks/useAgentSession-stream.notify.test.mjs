import assert from "node:assert/strict";
import test, { afterEach } from "node:test";

// The agent's notify host tool follows the session's effective notification
// level: attention and off answer that notifications are off; default and all
// show the notification as before.

const { runHostTool } = await import("./useAgentSession-stream.ts");
const { notificationLevelsRevision, publishServerNotificationLevels, resetNotificationLevelStoreForTests } = await import("../lib/notification-level-store.ts");
const { resetSessionListStoreForTests } = await import("../lib/session-list-store.ts");
const { workspaceMarkKeys } = await import("../lib/workspace-mark.ts");

const previousNotification = globalThis.Notification;
const shown = [];
class FakeNotification {
  static permission = "granted";
  constructor(title, options) {
    shown.push([title, options?.body]);
  }
}
globalThis.Notification = FakeNotification;

afterEach(() => {
  shown.length = 0;
  resetNotificationLevelStoreForTests();
  resetSessionListStoreForTests();
});
test.after(() => {
  if (previousNotification === undefined) delete globalThis.Notification;
  else globalThis.Notification = previousNotification;
});

function setLevels(levels) {
  publishServerNotificationLevels(levels, notificationLevelsRevision());
}

const notify = (sessionId, place) => runHostTool("notify", { title: "Build done", message: "All green" }, { openUrl: () => "" }, sessionId, undefined, place);

test("default and all show the agent's notification", async () => {
  setLevels({ sessions: {}, workspaces: {} });
  assert.deepEqual(await notify("s1"), { text: "Notification shown", isError: false });
  assert.deepEqual(shown, [["Build done", "All green"]]);

  shown.length = 0;
  setLevels({ sessions: { s1: "all" }, workspaces: {} });
  assert.deepEqual(await notify("s1"), { text: "Notification shown", isError: false });
  assert.deepEqual(shown, [["Build done", "All green"]]);
});

test("attention and off turn the agent's notify tool off for the session", async () => {
  for (const level of ["attention", "off"]) {
    setLevels({ sessions: { s1: level }, workspaces: {} });
    assert.deepEqual(await notify("s1"), { text: "Notifications are turned off for this session", isError: false }, level);
    assert.deepEqual(shown, [], level);
  }
});

test("a workspace level reaches a session through its fallback place, and a session's own level overrides it", async () => {
  const place = { hostId: "local", cwd: "C:/example/proj" };
  const [key] = workspaceMarkKeys(place);
  setLevels({ sessions: {}, workspaces: { [key]: "off" } });
  assert.deepEqual(await notify("fresh", place), { text: "Notifications are turned off for this session", isError: false });
  setLevels({ sessions: { fresh: "all" }, workspaces: { [key]: "off" } });
  assert.deepEqual(await notify("fresh", place), { text: "Notification shown", isError: false });
  assert.deepEqual(shown, [["Build done", "All green"]]);
});
