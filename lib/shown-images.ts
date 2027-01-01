import type { HostToolDefinition } from "./pi-types";
import { isRecord } from "./type-guards";
import type { AgentMessage, AssistantContentBlock, TextContent, ToolResultMessage } from "./types";

/** The tool an agent calls to put an image in front of the user. */
export const SHOW_IMAGE_TOOL = "show_image";

/** Most files one show_image call shows at once. */
export const MAX_SHOW_IMAGE_PATHS = 8;
/** Input file size cap; larger files are refused before they are read. */
export const MAX_SHOW_IMAGE_INPUT_BYTES = 20 * 1024 * 1024;
/** Long side of the image that enters the tool result (animated GIFs stay as they are, see below). */
export const MAX_SHOW_IMAGE_SIDE = 2048;
/** Animated GIFs are kept byte-for-byte up to this size so their animation survives. */
export const MAX_SHOW_IMAGE_ANIMATED_GIF_BYTES = 1024 * 1024;
/** Total encoded image bytes one tool result may carry (base64 of this plus JSON stays far below the host link's 8 MB line,
 * even when a turn repeats all its messages). */
export const MAX_SHOW_IMAGE_RESULT_BYTES = 1024 * 1024;
export const MAX_SHOW_IMAGE_CAPTION_CHARS = 2000;

/** The server answers show_image itself (registered for every session, not behind the Agent tools gate). */
export const SHOW_IMAGE_TOOL_DEFINITION: HostToolDefinition = {
  name: SHOW_IMAGE_TOOL,
  label: "Show image",
  // Essential keeps it in the model's tool list; discoverable host tools are mounted as bash commands when bash is active.
  loadMode: "essential",
  description:
    "Show one or more images to the user directly in the chat (screenshot, chart, diagram, mock-up or photo). "
    + "Use this whenever the user should see an image: show a screenshot after changing the UI, a chart or diagram you made, or any picture you want the user to look at, instead of only describing it or pasting a path. "
    + "Accepts PNG, JPEG, GIF and WebP up to 20 MB; large images are scaled down to 2048 px on the long side and compressed, and an animated GIF over 1 MB is shown as its first frame. "
    + "Captions are shown under the images. The images stay in the session history so the user can open them again later.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Absolute file path, workspace-relative path, or a local:// URL of an image on this session's host.",
        },
        paths: {
          type: "array",
          items: { type: "string" },
          maxItems: MAX_SHOW_IMAGE_PATHS,
          description: `Several images to show at once (up to ${MAX_SHOW_IMAGE_PATHS}).`,
        },
        captions: {
          type: "array",
          items: { type: "string" },
          maxItems: MAX_SHOW_IMAGE_PATHS,
          description:
            "One short caption per image, in the order of the images (path first when both path and paths are given; "
            + "an empty string leaves that image without one). Give each image its own caption through this when several are shown.",
        },
        caption: {
          type: "string",
          description: "Optional caption for what concerns all the shown images, shown under them.",
        },
      },
    },
};

/** An image the agent showed on purpose: it stays visible in the transcript, never folded with the tool activity. */
export function isShownImageCall(block: AssistantContentBlock): boolean {
  return block.type === "toolCall" && block.toolName === SHOW_IMAGE_TOOL;
}

/** The tool name omp refused because an extension already defines it (omp's `RPC host tool "x" conflicts with an existing tool`). */
export function conflictingHostToolName(error: unknown): string | null {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const match = /host tool "([^"]+)" conflicts with an existing tool/i.exec(message);
  return match?.[1] ?? null;
}

export interface ShowImageRequest {
  paths: string[];
  /** One per image (empty = none for that image); only when at least one is not empty. */
  captions?: string[];
  caption?: string;
}

/** Validate the tool's arguments; throws a message the agent can act on. */
export function parseShowImageArgs(args: unknown): ShowImageRequest {
  if (!isRecord(args)) throw new Error("show_image arguments must be an object.");
  const paths: string[] = [];
  const addPath = (value: unknown, field: string) => {
    if (typeof value !== "string" || !value.trim()) {
      throw new Error(`show_image argument "${field}" must be a non-empty path string.`);
    }
    const path = value.trim();
    if (path.length > 4096 || path.includes("\0")) throw new Error(`show_image argument "${field}" is not a valid file path.`);
    paths.push(path);
  };
  if (args.path !== undefined && args.path !== null) addPath(args.path, "path");
  if (args.paths !== undefined && args.paths !== null) {
    if (!Array.isArray(args.paths)) throw new Error('show_image argument "paths" must be an array of file paths.');
    args.paths.forEach((entry, index) => addPath(entry, `paths[${index}]`));
  }
  if (paths.length === 0) throw new Error('show_image needs a "path" or "paths".');
  if (paths.length > MAX_SHOW_IMAGE_PATHS) {
    throw new Error(`show_image accepts at most ${MAX_SHOW_IMAGE_PATHS} paths per call.`);
  }
  let caption: string | undefined;
  if (args.caption !== undefined && args.caption !== null) {
    if (typeof args.caption !== "string") throw new Error('show_image argument "caption" must be a string.');
    caption = args.caption.trim();
    if (caption.length > MAX_SHOW_IMAGE_CAPTION_CHARS) {
      throw new Error(`show_image argument "caption" exceeds ${MAX_SHOW_IMAGE_CAPTION_CHARS} characters.`);
    }
    if (!caption) caption = undefined;
  }
  let captions: string[] | undefined;
  if (args.captions !== undefined && args.captions !== null) {
    if (!Array.isArray(args.captions)) throw new Error('show_image argument "captions" must be an array of strings.');
    if (args.captions.length > paths.length) {
      throw new Error(`show_image got ${args.captions.length} captions for ${paths.length} image(s): at most one per image, in their order.`);
    }
    captions = args.captions.map((entry, index) => {
      if (typeof entry !== "string") throw new Error(`show_image argument "captions[${index}]" must be a string.`);
      const caption = entry.trim();
      if (caption.length > MAX_SHOW_IMAGE_CAPTION_CHARS) {
        throw new Error(`show_image argument "captions[${index}]" exceeds ${MAX_SHOW_IMAGE_CAPTION_CHARS} characters.`);
      }
      return caption;
    });
    if (!captions.some(Boolean)) captions = undefined;
  }
  return { paths, ...(captions ? { captions } : {}), ...(caption ? { caption } : {}) };
}

/** Display name of a path (the file's last segment; `local://` URLs and both separators work). */
export function shownImageName(path: string): string {
  const withoutQuery = path.split(/[?#]/, 1)[0];
  const parts = withoutQuery.split(/[\\/]+/).filter(Boolean);
  const name = parts[parts.length - 1];
  return name && name !== "local:" ? name : "image";
}

/** The text line the tool result carries per image: the model sees it and history can rebuild the card from it. */
export function formatShownImageLine(name: string, width: number, height: number): string {
  return `Shown to the user: ${name.replace(/[\r\n]+/g, " ")} (${width}x${height})`;
}

const SHOWN_LINE_RE = /^Shown to the user: (.+) \((\d+)x(\d+)\)$/;

export interface ShownImageLineMeta {
  name: string;
  width: number;
  height: number;
}

/** Parse the `Shown to the user: <name> (<w>x<h>)` lines of a tool result's text. */
export function parseShownImageLines(text: string): ShownImageLineMeta[] {
  const found: ShownImageLineMeta[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = SHOWN_LINE_RE.exec(line.trim());
    if (!match) continue;
    found.push({ name: match[1], width: Number(match[2]), height: Number(match[3]) });
  }
  return found;
}

/** The browser- or lightbox-usable source of an image block: media URL when present, else inline data. */
export function imageBlockSrc(block: unknown): string | null {
  if (!isRecord(block) || block.type !== "image") return null;
  if (typeof block.url === "string" && block.url) return block.url;
  const data = block.data;
  if (typeof data === "string" && data) {
    if (data.startsWith("data:")) return data;
    if (data.startsWith("blob:sha256:")) {
      const hash = data.slice("blob:sha256:".length);
      if (/^[a-f0-9]{64}$/.test(hash)) return `/api/media/${hash}`;
      return null;
    }
    const mimeType = typeof block.mimeType === "string" && block.mimeType.startsWith("image/") ? block.mimeType : "image/png";
    return `data:${mimeType};base64,${data}`;
  }
  const source = block.source;
  if (isRecord(source)) {
    if (source.type === "url" && typeof source.url === "string" && source.url) return source.url;
    if (source.type === "base64" && typeof source.data === "string" && source.data) {
      const mimeType = typeof source.media_type === "string" && source.media_type.startsWith("image/") ? source.media_type : "image/png";
      return `data:${mimeType};base64,${source.data}`;
    }
  }
  return null;
}

function resultText(content: ToolResultMessage["content"] | undefined): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is TextContent => isRecord(block) && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

export interface ShownImageEntry {
  src: string;
  name: string;
  width: number | null;
  height: number | null;
  /** This image's own caption (`captions[i]`). */
  caption?: string;
}

export interface ShownImageResultInfo {
  /** Empty while the call is still running. */
  images: ShownImageEntry[];
  caption?: string;
  /** Why the call failed; the card shows this one line instead of an image. */
  error?: string;
}

/** Read what a show_image tool result should render: its images (in call order), caption and error. */
export function readShownImageResult(result: ToolResultMessage | undefined, input?: Record<string, unknown>): ShownImageResultInfo {
  const captionFromInput = input && typeof input.caption === "string" && input.caption.trim() ? input.caption.trim() : undefined;
  const details = result && isRecord(result.details) ? result.details : null;
  const captionFromDetails = details && typeof details.caption === "string" && details.caption.trim() ? details.caption.trim() : undefined;
  const caption = captionFromInput ?? captionFromDetails;
  const captionsFromInput = input && Array.isArray(input.captions) ? input.captions : null;
  const captionsFromDetails = details && Array.isArray(details.captions) ? details.captions : null;
  /** This image's own caption: the call's input first, then the result's details; empty means none. */
  const ownCaption = (index: number): string | undefined => {
    for (const captions of [captionsFromInput, captionsFromDetails]) {
      const entry = captions?.[index];
      if (typeof entry === "string" && entry.trim()) return entry.trim();
    }
    return undefined;
  };
  if (!result) return { images: [], ...(caption ? { caption } : {}) };
  const text = resultText(result.content);
  if (result.isError) return { images: [], ...(caption ? { caption } : {}), error: text.trim() || "show_image failed." };
  const lines = parseShownImageLines(text);
  const detailImages = details && Array.isArray(details.images) ? details.images : null;
  const images: ShownImageEntry[] = [];
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      const src = imageBlockSrc(block);
      if (!src) continue;
      const index = images.length;
      const fromLine = lines[index];
      const detail = detailImages ? detailImages[index] : undefined;
      const fromDetails = isRecord(detail) ? detail : null;
      const name = fromLine?.name
        ?? (fromDetails && typeof fromDetails.name === "string" ? fromDetails.name : undefined)
        ?? `Image ${index + 1}`;
      const width = fromLine?.width ?? (fromDetails && typeof fromDetails.width === "number" ? fromDetails.width : null);
      const height = fromLine?.height ?? (fromDetails && typeof fromDetails.height === "number" ? fromDetails.height : null);
      const own = ownCaption(index);
      images.push({ src, name, width: width ?? null, height: height ?? null, ...(own ? { caption: own } : {}) });
    }
  }
  if (images.length === 0) return { images: [], ...(caption ? { caption } : {}), error: text.trim() || "No image was shown." };
  return { images, ...(caption ? { caption } : {}) };
}

export interface ShownImageGalleryItem {
  src: string;
  name: string;
  width: number | null;
  height: number | null;
  /** This image's own caption. */
  caption?: string;
  /** The caption its call gave all its images together. */
  groupCaption?: string;
  /** The transcript entry of the assistant message that called show_image. */
  entryId: string | null;
  toolCallId: string;
  /** Milliseconds since the epoch (result time when known, else the assistant message time). */
  timestamp: number | null;
}

/** Every image a transcript shows with show_image, newest first. Shares the card's parser. */
export function collectShownImageGallery(messages: readonly AgentMessage[], entryIds: readonly string[] = []): ShownImageGalleryItem[] {
  const results = new Map<string, ToolResultMessage>();
  for (const message of messages) {
    if (message.role !== "toolResult") continue;
    if (message.partial === true) continue;
    results.set(message.toolCallId, message);
  }
  const items: ShownImageGalleryItem[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (message.role !== "assistant") continue;
    const content = message.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || !isShownImageCall(block) || block.type !== "toolCall") continue;
      const result = results.get(block.toolCallId);
      const info = readShownImageResult(result, block.input);
      if (info.error) continue;
      const messageTime = message.timestamp;
      const timestamp = typeof result?.timestamp === "number" && Number.isFinite(result.timestamp)
        ? result.timestamp
        : typeof messageTime === "number" && Number.isFinite(messageTime)
          ? messageTime
          : null;
      for (const image of info.images) {
        items.push({
          ...image,
          ...(info.caption ? { groupCaption: info.caption } : {}),
          entryId: entryIds[index] ?? null,
          toolCallId: block.toolCallId,
          timestamp,
        });
      }
    }
  }
  return items.reverse();
}
