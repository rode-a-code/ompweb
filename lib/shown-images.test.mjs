import assert from "node:assert/strict";
import test from "node:test";

const {
  SHOW_IMAGE_TOOL,
  SHOW_IMAGE_TOOL_DEFINITION,
  MAX_SHOW_IMAGE_RESULT_BYTES,
  MAX_SHOW_IMAGE_ANIMATED_GIF_BYTES,
  isShownImageCall,
  conflictingHostToolName,
  parseShowImageArgs,
  formatShownImageLine,
  parseShownImageLines,
  shownImageName,
  imageBlockSrc,
  readShownImageResult,
  collectShownImageGallery,
} = await import("./shown-images.ts");

const URL_A = `/api/media/${"a".repeat(64)}`;
const URL_B = `/api/media/${"b".repeat(64)}`;

test("show_image definition asks for a path or paths plus an optional caption", () => {
  assert.equal(SHOW_IMAGE_TOOL, "show_image");
  assert.equal(SHOW_IMAGE_TOOL_DEFINITION.name, SHOW_IMAGE_TOOL);
  // Essential keeps it top-level; a discoverable host tool is mounted as a bash command while bash is active.
  assert.equal(SHOW_IMAGE_TOOL_DEFINITION.loadMode, "essential");
  assert.match(SHOW_IMAGE_TOOL_DEFINITION.description, /screenshot/i);
  assert.match(SHOW_IMAGE_TOOL_DEFINITION.description, /chart/i);
  assert.match(SHOW_IMAGE_TOOL_DEFINITION.description, /caption/i);
  const properties = SHOW_IMAGE_TOOL_DEFINITION.parameters.properties;
  assert.equal(properties.path.type, "string");
  assert.equal(properties.paths.type, "array");
  assert.equal(properties.paths.maxItems, 8);
  assert.equal(properties.caption.type, "string");
  // One caption per image, in the order of the images; `caption` stays for what concerns all of them.
  assert.equal(properties.captions.type, "array");
  assert.equal(properties.captions.items.type, "string");
  assert.match(properties.captions.description, /one short caption per image/i);
  assert.match(properties.captions.description, /several are shown/i);
  assert.match(properties.caption.description, /all the shown images/i);
});

test("the per-call result budget is about 1 MiB and the animated GIF cap fits inside it", () => {
  assert.equal(MAX_SHOW_IMAGE_RESULT_BYTES, 1024 * 1024);
  assert.equal(MAX_SHOW_IMAGE_ANIMATED_GIF_BYTES, 1024 * 1024);
  assert.ok(MAX_SHOW_IMAGE_ANIMATED_GIF_BYTES <= MAX_SHOW_IMAGE_RESULT_BYTES);
});

test("parseShowImageArgs accepts path, paths or both and validates every field", () => {
  assert.deepEqual(parseShowImageArgs({ path: " shots/a.png ", caption: " After " }), { paths: ["shots/a.png"], caption: "After" });
  assert.deepEqual(parseShowImageArgs({ paths: ["a.png", "b.png"] }), { paths: ["a.png", "b.png"] });
  assert.deepEqual(parseShowImageArgs({ path: "/tmp/a.png", paths: ["local://b.png"] }), { paths: ["/tmp/a.png", "local://b.png"] });
  assert.deepEqual(parseShowImageArgs({ path: "a.png", caption: "   " }), { paths: ["a.png"] });
  assert.throws(() => parseShowImageArgs(null), /must be an object/);
  assert.throws(() => parseShowImageArgs({}), /needs a "path" or "paths"/);
  assert.throws(() => parseShowImageArgs({ path: "" }), /non-empty path/);
  assert.throws(() => parseShowImageArgs({ path: "   " }), /non-empty path/);
  assert.throws(() => parseShowImageArgs({ paths: "a.png" }), /must be an array/);
  assert.throws(() => parseShowImageArgs({ paths: [] }), /needs a "path" or "paths"/);
  assert.throws(() => parseShowImageArgs({ paths: ["a.png", ""] }), /paths\[1\]/);
  assert.throws(() => parseShowImageArgs({ paths: Array.from({ length: 9 }, (_, i) => `${i}.png`) }), /at most 8/);
  assert.throws(() => parseShowImageArgs({ path: "a.png", caption: 7 }), /caption.*string/);
  assert.throws(() => parseShowImageArgs({ path: "a.png", caption: "x".repeat(2001) }), /caption.*exceeds 2000/);
  assert.throws(() => parseShowImageArgs({ path: "a\u0000b.png" }), /not a valid file path/);
  assert.throws(() => parseShowImageArgs({ path: `${"a".repeat(4097)}.png` }), /not a valid file path/);
});

test("parseShowImageArgs takes one trimmed caption per image, in the order path then paths", () => {
  assert.deepEqual(parseShowImageArgs({ paths: [" a.png ", "b.png"], captions: [" Before ", "After"] }), { paths: ["a.png", "b.png"], captions: ["Before", "After"] });
  assert.deepEqual(parseShowImageArgs({ path: "a.png", paths: ["b.png"], captions: ["One", "Two"], caption: "Both" }), {
    paths: ["a.png", "b.png"],
    captions: ["One", "Two"],
    caption: "Both",
  });
  // Fewer captions than images, an empty one for an image without, and a single image with only `captions`.
  assert.deepEqual(parseShowImageArgs({ paths: ["a.png", "b.png", "c.png"], captions: ["a", "", "c"] }), { paths: ["a.png", "b.png", "c.png"], captions: ["a", "", "c"] });
  assert.deepEqual(parseShowImageArgs({ path: "a.png", captions: ["Only one"] }), { paths: ["a.png"], captions: ["Only one"] });
  // Only empty captions: none.
  assert.deepEqual(parseShowImageArgs({ path: "a.png", captions: ["  "] }), { paths: ["a.png"] });
  assert.throws(() => parseShowImageArgs({ path: "a.png", captions: "x" }), /captions" must be an array/);
  assert.throws(() => parseShowImageArgs({ path: "a.png", captions: ["a", "b"] }), /2 captions for 1 image/);
  assert.throws(() => parseShowImageArgs({ paths: ["a.png", "b.png", "c.png"], captions: ["a", "b", "c", "d"] }), /4 captions for 3 image/);
  assert.throws(() => parseShowImageArgs({ paths: ["a.png", "b.png"], captions: ["a", 7] }), /captions\[1\].*string/);
  assert.throws(() => parseShowImageArgs({ path: "a.png", captions: ["x".repeat(2001)] }), /captions\[0\].*exceeds 2000/);
});

test("conflictingHostToolName reads omp's duplicate-host-tool error", () => {
  assert.equal(conflictingHostToolName(new Error('RPC host tool "show_image" conflicts with an existing tool')), "show_image");
  assert.equal(conflictingHostToolName('omp command failed: RPC host tool "other" conflicts with an existing tool'), "other");
  assert.equal(conflictingHostToolName(new Error("RPC host tool names must be unique")), null);
  assert.equal(conflictingHostToolName("network down"), null);
});

test("shown image lines round-trip name, width and height", () => {
  const line = formatShownImageLine("chart (final).png", 1280, 800);
  assert.equal(line, "Shown to the user: chart (final).png (1280x800)");
  assert.deepEqual(parseShownImageLines(`intro\n${line}\n${formatShownImageLine("b.png", 10, 20)}`), [
    { name: "chart (final).png", width: 1280, height: 800 },
    { name: "b.png", width: 10, height: 20 },
  ]);
  assert.equal(formatShownImageLine("bad\nname.png", 1, 2), "Shown to the user: bad name.png (1x2)");
});

test("shownImageName handles absolute, workspace-relative, local:// and Windows paths", () => {
  assert.equal(shownImageName("shots/chart.png"), "chart.png");
  assert.equal(shownImageName("C:\\tmp\\shot.png"), "shot.png");
  assert.equal(shownImageName("local://diagram.webp"), "diagram.webp");
  assert.equal(shownImageName("/tmp/a.png?raw=1"), "a.png");
  assert.equal(shownImageName("/"), "image");
});

test("isShownImageCall and imageBlockSrc handle every image shape", () => {
  assert.equal(isShownImageCall({ type: "toolCall", toolCallId: "1", toolName: "show_image", input: {} }), true);
  assert.equal(isShownImageCall({ type: "toolCall", toolCallId: "1", toolName: "read", input: {} }), false);
  assert.equal(isShownImageCall({ type: "text", text: "show_image" }), false);
  assert.equal(imageBlockSrc({ type: "image", url: URL_A }), URL_A);
  assert.equal(imageBlockSrc({ type: "image", data: `blob:sha256:${"c".repeat(64)}` }), `/api/media/${"c".repeat(64)}`);
  assert.equal(imageBlockSrc({ type: "image", data: "QUJD", mimeType: "image/webp" }), "data:image/webp;base64,QUJD");
  assert.equal(imageBlockSrc({ type: "image", source: { type: "url", url: "https://example.com/a.png" } }), "https://example.com/a.png");
  assert.equal(imageBlockSrc({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "QUJD" } }), "data:image/jpeg;base64,QUJD");
  assert.equal(imageBlockSrc({ type: "image" }), null);
  assert.equal(imageBlockSrc({ type: "text", text: "x" }), null);
});

test("readShownImageResult reads the text lines, URL images, caption and error", () => {
  const result = {
    role: "toolResult",
    toolCallId: "c1",
    toolName: "show_image",
    content: [
      { type: "text", text: `${formatShownImageLine("one.png", 100, 50)}\n${formatShownImageLine("two.webp", 20, 30)}` },
      { type: "image", url: URL_A },
      { type: "image", url: URL_B },
    ],
  };
  assert.deepEqual(readShownImageResult(result, { path: "one.png", caption: "Two charts" }), {
    images: [
      { src: URL_A, name: "one.png", width: 100, height: 50 },
      { src: URL_B, name: "two.webp", width: 20, height: 30 },
    ],
    caption: "Two charts",
  });
  // No result yet: running, caption still available.
  assert.deepEqual(readShownImageResult(undefined, { caption: "Soon" }), { images: [], caption: "Soon" });
  // Live details before history strips them.
  assert.deepEqual(readShownImageResult({
    role: "toolResult",
    toolCallId: "c2",
    content: [{ type: "image", url: URL_A }],
    details: { caption: "Detail caption", images: [{ name: "x.png", width: 7, height: 9 }] },
  }, {}), {
    images: [{ src: URL_A, name: "x.png", width: 7, height: 9 }],
    caption: "Detail caption",
  });
  assert.deepEqual(readShownImageResult({
    role: "toolResult",
    toolCallId: "c3",
    isError: true,
    content: [{ type: "text", text: "Cannot show a.txt: not a PNG, JPEG, GIF or WebP image." }],
  }, {}), {
    images: [],
    error: "Cannot show a.txt: not a PNG, JPEG, GIF or WebP image.",
  });
  // A non-error result without an image is shown as a failure, not an empty card.
  assert.equal(readShownImageResult({
    role: "toolResult",
    toolCallId: "c4",
    content: [{ type: "text", text: "no image here" }],
  }, {}).error, "no image here");
});

test("readShownImageResult gives each image its own caption from the call's input, else the result's details", () => {
  const result = {
    role: "toolResult",
    toolCallId: "c1",
    content: [
      { type: "text", text: `${formatShownImageLine("one.png", 100, 50)}\n${formatShownImageLine("two.webp", 20, 30)}` },
      { type: "image", url: URL_A },
      { type: "image", url: URL_B },
    ],
  };
  // The input wins; an empty entry leaves its image without a caption; the shared `caption` stays the call's.
  assert.deepEqual(readShownImageResult(result, { paths: ["one.png", "two.webp"], captions: [" Revenue ", ""], caption: "Both" }), {
    images: [
      { src: URL_A, name: "one.png", width: 100, height: 50, caption: "Revenue" },
      { src: URL_B, name: "two.webp", width: 20, height: 30 },
    ],
    caption: "Both",
  });
  // Live details (history strips them) when the input carries no captions.
  assert.deepEqual(readShownImageResult({
    ...result,
    details: { captions: ["", "Costs"], images: [{ name: "one.png" }, { name: "two.webp" }] },
  }, { caption: "Both" }), {
    images: [
      { src: URL_A, name: "one.png", width: 100, height: 50 },
      { src: URL_B, name: "two.webp", width: 20, height: 30, caption: "Costs" },
    ],
    caption: "Both",
  });
  // Fewer captions than images: the rest has none, as history without `captions` renders today.
  assert.deepEqual(readShownImageResult(result, { path: "one.png", captions: ["Only the first"] }).images.map((image) => image.caption ?? null), ["Only the first", null]);
  assert.deepEqual(readShownImageResult(result, { paths: ["one.png", "two.webp"], caption: "Old" }), {
    images: [
      { src: URL_A, name: "one.png", width: 100, height: 50 },
      { src: URL_B, name: "two.webp", width: 20, height: 30 },
    ],
    caption: "Old",
  });
});

test("collectShownImageGallery lists shown images newest first across tool calls and history", () => {
  const messages = [
    { role: "user", content: "show me", timestamp: 1 },
    {
      role: "assistant",
      timestamp: 100,
      content: [
        { type: "toolCall", toolCallId: "other", toolName: "read", input: { path: "a.png" } },
        { type: "toolCall", toolCallId: "c1", toolName: "show_image", input: { paths: ["one.png", "one-b.png"], captions: ["First", "Second"], caption: "Both" } },
      ],
    },
    {
      role: "toolResult",
      toolCallId: "c1",
      toolName: "show_image",
      timestamp: 150,
      content: [
        { type: "text", text: `${formatShownImageLine("one.png", 100, 50)}\n${formatShownImageLine("one-b.png", 40, 20)}` },
        { type: "image", url: URL_A },
        { type: "image", url: URL_B },
      ],
    },
    {
      role: "assistant",
      timestamp: 200,
      content: [{ type: "toolCall", toolCallId: "c2", toolName: "show_image", input: { path: "two.png" } }],
    },
    {
      role: "toolResult",
      toolCallId: "c2",
      toolName: "show_image",
      timestamp: 250,
      content: [
        { type: "text", text: formatShownImageLine("two.png", 640, 480) },
        { type: "image", url: URL_B },
      ],
    },
    { role: "assistant", timestamp: 300, content: [{ type: "toolCall", toolCallId: "c3", toolName: "show_image", input: { path: "bad.png" } }] },
    { role: "toolResult", toolCallId: "c3", toolName: "show_image", isError: true, content: [{ type: "text", text: "Image file not found: bad.png" }] },
    // Partial results carry no image yet and never appear in the gallery.
    { role: "assistant", timestamp: 400, content: [{ type: "toolCall", toolCallId: "c4", toolName: "show_image", input: { path: "wait.png" } }] },
    { role: "toolResult", toolCallId: "c4", toolName: "show_image", partial: true, content: [{ type: "text", text: "" }] },
  ];
  const entryIds = ["e0", "e1", "e2", "e3", "e4", "e5", "e6", "e7", "e8"];
  const items = collectShownImageGallery(messages, entryIds);
  // Each image carries its own caption and the one its call gave all of them; an older call has only the latter.
  assert.deepEqual(items.map((item) => [item.name, item.toolCallId, item.entryId, item.timestamp, item.caption ?? null, item.groupCaption ?? null]), [
    ["two.png", "c2", "e3", 250, null, null],
    ["one-b.png", "c1", "e1", 150, "Second", "Both"],
    ["one.png", "c1", "e1", 150, "First", "Both"],
  ]);
  const old = collectShownImageGallery([
    { role: "assistant", content: [{ type: "toolCall", toolCallId: "old", toolName: "show_image", input: { path: "one.png", caption: "First" } }] },
    { role: "toolResult", toolCallId: "old", content: [{ type: "text", text: formatShownImageLine("one.png", 1, 1) }, { type: "image", url: URL_A }] },
  ]);
  assert.deepEqual(old.map((item) => [item.caption ?? null, item.groupCaption ?? null]), [[null, "First"]]);
  assert.equal(items[0].src, URL_B);
  assert.equal(items[1].src, URL_B);
  assert.equal(items[2].src, URL_A);
  // A missing entry id list still yields items.
  assert.equal(collectShownImageGallery(messages)[0].entryId, null);
});
