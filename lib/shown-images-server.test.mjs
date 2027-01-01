import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

const { prepareShownImage, executeShowImageTool, readShownImageFile } = await import("./shown-images-server.ts");

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
const SESSION_ID = "11111111-1111-4111-8111-111111111111";

function fileInfo(size) {
  return { path: "", name: "a.png", size, mtimeMs: 0, isDirectory: false, language: "", mime: "image/png", previewKind: null };
}

function workspaceError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function makeHost({ bytes = PNG, open, read, resolveLocalFile, chunkSize } = {}) {
  const calls = { open: [], chunks: [], closed: [], resolved: [] };
  const workspaceOps = {
    async resolveLocalFile(id, uri, sessionFile) {
      calls.resolved.push({ id, uri, sessionFile });
      return resolveLocalFile ? resolveLocalFile(id, uri, sessionFile) : { ok: true, value: { path: "/work/local/a.png" } };
    },
    async openFile(input) {
      calls.open.push(input);
      if (open) return open(input);
      return { ok: true, value: { id: "read-1", info: fileInfo(bytes.length) } };
    },
    async readFileChunk(id, offset, length) {
      calls.chunks.push({ id, offset, length });
      if (read) return read(id, offset, length);
      const end = Math.min(bytes.length, offset + Math.min(length, chunkSize ?? length));
      return { ok: true, value: bytes.subarray(offset, end) };
    },
    async closeFile(id) {
      calls.closed.push(id);
      return { ok: true, value: null };
    },
  };
  return {
    calls,
    host: {
      id: "local",
      label: "This machine",
      status: () => "online",
      onStatus: () => () => {},
      workspaceOps,
    },
  };
}

const ctx = (overrides = {}) => ({ sessionId: SESSION_ID, sessionFile: "/sessions/s.jsonl", cwd: "/work", ...overrides });

test("prepareShownImage uses magic bytes for PNG, JPEG, GIF and WebP and keeps small images as they are", async () => {
  const jpeg = Buffer.from(await new Bun.Image(PNG).jpeg().bytes());
  const webp = Buffer.from(await new Bun.Image(PNG).webp().bytes());
  for (const [bytes, mime] of [[PNG, "image/png"], [jpeg, "image/jpeg"], [GIF, "image/gif"], [webp, "image/webp"]]) {
    const prepared = await prepareShownImage("a", bytes);
    assert.equal(prepared.mimeType, mime);
    assert.deepEqual(prepared.bytes, bytes);
    assert.equal(prepared.base64, bytes.toString("base64"));
    assert.equal(prepared.width, 1);
    assert.equal(prepared.height, 1);
  }
});

test("prepareShownImage rejects non-images, oversized input and undecodable magic bytes", async () => {
  await assert.rejects(() => prepareShownImage("a", Buffer.from("not an image")), /not a PNG, JPEG, GIF or WebP image/);
  await assert.rejects(() => prepareShownImage("a", Buffer.from("<svg></svg>")), /not a PNG, JPEG, GIF or WebP image/);
  await assert.rejects(() => prepareShownImage("a", Buffer.alloc(20 * 1024 * 1024 + 1)), /too large.*20\.0 MB/);
  // Correct PNG magic, truncated body: magic passes, decoding fails.
  await assert.rejects(() => prepareShownImage("a", PNG.subarray(0, 12)), /could not be decoded as an image/);
});

test("prepareShownImage scales images over 2048 px down and re-encodes them to WebP", async () => {
  const large = Buffer.from(await new Bun.Image(PNG).resize(3000, 2000, { fit: "fill" }).png().bytes());
  const prepared = await prepareShownImage("big.png", large);
  assert.equal(prepared.width, 2048);
  assert.equal(prepared.height, 1365);
  assert.equal(prepared.mimeType, "image/webp");
  assert.ok(prepared.bytes.length <= 1024 * 1024);
  const meta = await new Bun.Image(prepared.bytes).metadata();
  assert.equal(meta.width, 2048);
  assert.equal(meta.height, 1365);
  // The line the model and history see carries the prepared dimensions.
  assert.ok(prepared.base64.length > 0);
});

test("prepareShownImage keeps animated GIFs up to 1 MiB and shows the first frame above that", async () => {
  // A tiny animated GIF (the NETSCAPE loop extension marks it animated) stays byte-for-byte.
  const animated = Buffer.concat([GIF, Buffer.from("NETSCAPE2.0")]);
  const kept = await prepareShownImage("small.gif", animated);
  assert.deepEqual(kept.bytes, animated);
  assert.equal(kept.mimeType, "image/gif");
  assert.equal(kept.note, undefined);

  const demo = readFileSync(fileURLToPath(new URL("../docs/demo.gif", import.meta.url)));
  assert.ok(demo.length > 1024 * 1024);
  const firstFrame = await prepareShownImage("demo.gif", demo);
  assert.equal(firstFrame.mimeType, "image/webp");
  assert.ok(firstFrame.bytes.length <= 1024 * 1024);
  assert.match(firstFrame.note, /animated GIF larger than 1\.0 MB.*first frame/);
  assert.ok(Math.max(firstFrame.width, firstFrame.height) <= 2048);
});

test("prepareShownImage compresses below the result budget or refuses", async () => {
  const large = Buffer.from(await new Bun.Image(PNG).resize(3000, 2000, { fit: "fill" }).png().bytes());
  await assert.rejects(() => prepareShownImage("big.png", large, 10), /could not be compressed under/);
  const budgeted = await prepareShownImage("big.png", large, 600);
  assert.ok(budgeted.bytes.length <= 600);
  assert.equal(budgeted.mimeType, "image/webp");
  assert.ok(Math.max(budgeted.width, budgeted.height) <= 2048);
});

test("readShownImageFile reads chunks through the host workspace ops and closes the handle", async () => {
  const { host, calls } = makeHost({ chunkSize: 10 });
  const file = await readShownImageFile(host, ctx(), "shots/a.png");
  assert.equal(file.name, "a.png");
  assert.deepEqual(file.bytes, PNG);
  assert.equal(calls.open.length, 1);
  assert.deepEqual(calls.open[0], {
    segments: ["work", "shots", "a.png"],
    sessionId: SESSION_ID,
    sessionFile: "/sessions/s.jsonl",
    owner: { sessionId: SESSION_ID, cwd: "/work" },
  });
  assert.ok(calls.chunks.length > 1, "read in pieces");
  assert.equal(calls.chunks[0].offset, 0);
  assert.deepEqual(calls.closed, ["read-1"]);
});

test("readShownImageFile resolves local:// through the host and refuses bad URIs", async () => {
  const { host, calls } = makeHost();
  const file = await readShownImageFile(host, ctx(), "local://out/pic.png");
  assert.equal(file.name, "a.png");
  assert.deepEqual(calls.resolved, [{ id: SESSION_ID, uri: "local://out/pic.png", sessionFile: "/sessions/s.jsonl" }]);
  assert.deepEqual(calls.open[0].segments, ["work", "local", "a.png"]);
  await assert.rejects(() => readShownImageFile(host, ctx(), "local://../escape.png"), /Path traversal/);
});

test("executeShowImageTool returns the line, image block data and caption", async () => {
  const { host, calls } = makeHost();
  const result = await executeShowImageTool(host, ctx(), { path: "shots/a.png", caption: "The chart" });
  assert.equal(result.text, "Shown to the user: a.png (1x1)");
  assert.equal(result.caption, "The chart");
  assert.deepEqual(result.images, [{ name: "a.png", data: PNG.toString("base64"), mimeType: "image/png", width: 1, height: 1 }]);
  assert.deepEqual(calls.closed, ["read-1"]);
});

test("executeShowImageTool passes one caption per image through, in call order", async () => {
  const { host } = makeHost();
  const result = await executeShowImageTool(host, ctx(), { path: "/tmp/a.png", paths: ["C:\\shots\\b.png"], captions: [" First ", ""] });
  assert.deepEqual(result.captions, ["First", ""]);
  assert.equal(result.caption, undefined, "no shared caption was given");
  assert.equal(result.text, `Shown to the user: a.png (1x1)\nShown to the user: b.png (1x1)`);
  assert.equal((await executeShowImageTool(host, ctx(), { path: "a.png", captions: ["  "] })).captions, undefined, "empty captions are none");
});

test("an animated GIF over 1 MiB is shown as its first frame and the text says so", async () => {
  const demo = readFileSync(fileURLToPath(new URL("../docs/demo.gif", import.meta.url)));
  const { host } = makeHost({ bytes: demo });
  const result = await executeShowImageTool(host, ctx(), { path: "demo.gif" });
  assert.match(result.text, /^Shown to the user: demo\.gif \(\d+x\d+\)/);
  assert.match(result.text, /animated GIF larger than 1\.0 MB.*first frame/);
  assert.equal(result.images.length, 1);
  assert.equal(result.images[0].mimeType, "image/webp");
  assert.ok(result.images[0].data.length <= Math.ceil((1024 * 1024) / 3) * 4);
});

test("executeShowImageTool handles several paths and absolute windows-style paths", async () => {
  const { host, calls } = makeHost();
  const result = await executeShowImageTool(host, ctx(), { paths: ["/tmp/a.png", "C:\\shots\\b.png"] });
  assert.equal(result.text, `Shown to the user: a.png (1x1)\nShown to the user: b.png (1x1)`);
  assert.equal(result.images.length, 2);
  assert.deepEqual(calls.open[0].segments, ["tmp", "a.png"]);
  assert.deepEqual(calls.open[1].segments, ["C:", "shots", "b.png"]);
});

test("executeShowImageTool reports clear errors for missing, refused, old-daemon and non-image files", async () => {
  const missing = makeHost({ open: async () => ({ ok: false, status: 404, code: "file_not_found", error: "Not found" }) });
  await assert.rejects(() => executeShowImageTool(missing.host, ctx(), { path: "shots/a.png" }), /Image file not found: shots\/a\.png/);

  const denied = makeHost({ open: async () => ({ ok: false, status: 403, code: "access_denied", error: "Access denied" }) });
  await assert.rejects(() => executeShowImageTool(denied.host, ctx(), { path: "/etc/passwd" }), /Cannot read \/etc\/passwd: it is outside what this session may read\./);

  const old = makeHost({ open: async () => { throw workspaceError(501, "workspace_unsupported", "Update the host daemon"); } });
  await assert.rejects(() => executeShowImageTool(old.host, ctx(), { path: "a.png" }), /host daemon on This machine is too old for show_image/);

  const notFile = makeHost({ open: async () => ({ ok: false, status: 400, code: "not_a_file", error: "Not a file" }) });
  await assert.rejects(() => executeShowImageTool(notFile.host, ctx(), { path: "a.png" }), /not a regular file/);

  const text = makeHost({ bytes: Buffer.from("plain text") });
  await assert.rejects(() => executeShowImageTool(text.host, ctx(), { path: "shots/a.txt" }), /Cannot show shots\/a\.txt: not a PNG, JPEG, GIF or WebP image\./);

  const huge = makeHost({ open: async () => ({ ok: true, value: { id: "read-1", info: fileInfo(20 * 1024 * 1024 + 1) } }) });
  await assert.rejects(() => executeShowImageTool(huge.host, ctx(), { path: "big.png" }), /too large.*limit is 20\.0 MB/);
  assert.deepEqual(huge.calls.closed, ["read-1"], "the handle closes when the size cap rejects the file");

  await assert.rejects(() => executeShowImageTool(makeHost().host, ctx(), { path: "a.png", caption: 3 }), /caption.*string/);
  await assert.rejects(() => executeShowImageTool(makeHost().host, ctx(), { path: "a.png", captions: ["one", "two"] }), /2 captions for 1 image/);
});
