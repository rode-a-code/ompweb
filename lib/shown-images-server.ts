// Server-only half of the show_image host tool: reads the file on the session's own host through the
// workspace daemon ops (the same authorization as the file API) and prepares the image bytes the tool
// result carries. Not loaded by the daemon, so Bun.Image is fine here.
import { filePathApiSegments } from "./file-paths";
import { LINK_LIMITS } from "./hosts/link-protocol";
import type { Host } from "./hosts/host";
import type { OpResult } from "./hosts/session-ops";
import { isLocalUri, parseLocalUri } from "./local-uri";
import { imageMimeType } from "./media-cache";
import { isValidSessionId } from "./session-file-references-core";
import { isRecord } from "./type-guards";
import {
  formatShownImageLine,
  MAX_SHOW_IMAGE_ANIMATED_GIF_BYTES,
  MAX_SHOW_IMAGE_INPUT_BYTES,
  MAX_SHOW_IMAGE_RESULT_BYTES,
  MAX_SHOW_IMAGE_SIDE,
  parseShowImageArgs,
  shownImageName,
} from "./shown-images";
import type { WorkspaceFileRequest } from "./workspace-types";

export interface ShowImageExecutionContext {
  sessionId: string | null;
  sessionFile: string | null;
  cwd: string;
  signal?: AbortSignal;
}

export interface ReadShownImage {
  /** Path as the agent gave it (for error messages). */
  rawPath: string;
  /** Absolute path on the session's host. */
  path: string;
  name: string;
  bytes: Buffer;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function megabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function row(value: unknown): { status?: number; code?: string; message?: string } {
  if (!isRecord(value)) return {};
  return {
    status: typeof value.status === "number" ? value.status : undefined,
    code: typeof value.code === "string" ? value.code : undefined,
    message: typeof value.message === "string" ? value.message : typeof value.error === "string" ? value.error : undefined,
  };
}

/** Turn a daemon op failure into a message the agent can act on. */
function describeFailure(rawPath: string, host: Host, failure: { status?: number; code?: string; message?: string }): Error {
  const { status, code, message } = failure;
  if (status === 501 || code === "workspace_unsupported" || code === "unknown_op") {
    return new Error(`Cannot read ${rawPath}: the ompweb host daemon on ${host.label} is too old for show_image. Update ompweb on that machine.`);
  }
  if (code === "file_not_found" || status === 404) return new Error(`Image file not found: ${rawPath}`);
  if (code === "access_denied" || status === 403) return new Error(`Cannot read ${rawPath}: it is outside what this session may read.`);
  if (code === "not_a_file") return new Error(`Cannot read ${rawPath}: it is not a regular file.`);
  if (status === 400 && code === "invalid_path") return new Error(`Cannot read ${rawPath}: ${message ?? "invalid path"}`);
  return new Error(`Cannot read ${rawPath}: ${message ?? code ?? "the host refused the request"}`);
}

async function callOp<T>(rawPath: string, host: Host, call: () => Promise<OpResult<T>>): Promise<T> {
  let result: OpResult<T>;
  try {
    result = await call();
  } catch (error) {
    const failure = row(error);
    if (failure.status !== undefined || failure.code !== undefined || failure.message !== undefined) {
      throw describeFailure(rawPath, host, failure);
    }
    throw new Error(`Cannot read ${rawPath}: ${messageOf(error)}`);
  }
  if (result.ok) return result.value;
  throw describeFailure(rawPath, host, { status: result.status, code: result.code, message: result.error });
}

/** Absolute path for an absolute or workspace-relative path (local:// is resolved on the host via its own op). */
function absoluteRequestedPath(rawPath: string, cwd: string): string {
  if (/^[A-Za-z]:[\\/]/.test(rawPath) || rawPath.startsWith("/") || rawPath.startsWith("\\\\") || rawPath.startsWith("//")) return rawPath;
  if (rawPath.startsWith("~/")) throw new Error(`Cannot read ${rawPath}: home-relative paths are not supported; use an absolute path.`);
  if (!cwd) throw new Error(`Cannot read ${rawPath}: workspace-relative paths need the session's working directory.`);
  const base = cwd.replace(/[\\/]+$/, "");
  let relative = rawPath.replace(/^\.\//, "");
  if (/^[A-Za-z]:[\\/]/.test(cwd) || cwd.startsWith("\\\\")) relative = relative.replace(/\\/g, "/");
  return `${base}/${relative}`;
}

/** Read an image file on the session's own host through its workspace file ops (authorization included). */
export async function readShownImageFile(host: Host, ctx: ShowImageExecutionContext, rawPath: string): Promise<ReadShownImage> {
  if (!host.workspaceOps) throw new Error(`Cannot read ${rawPath}: files on ${host.label} are not available to this session.`);
  let target = rawPath;
  let absolutePath: string;
  if (isLocalUri(rawPath)) {
    const parsed = parseLocalUri(rawPath, null);
    if (!parsed.ok) throw new Error(`Cannot read ${rawPath}: ${parsed.error}.`);
    const sessionId = ctx.sessionId;
    if (!sessionId) throw new Error(`Cannot read ${rawPath}: the session has no id yet.`);
    const resolved = await callOp(rawPath, host, () => host.workspaceOps.resolveLocalFile(sessionId, rawPath, ctx.sessionFile));
    target = resolved.path;
    absolutePath = resolved.path;
  } else {
    absolutePath = absoluteRequestedPath(rawPath, ctx.cwd);
  }
  const owner = ctx.sessionId && isValidSessionId(ctx.sessionId) && ctx.cwd
    ? { sessionId: ctx.sessionId, cwd: ctx.cwd }
    : undefined;
  const request: WorkspaceFileRequest = {
    segments: filePathApiSegments(absolutePath),
    sessionId: ctx.sessionId,
    sessionFile: ctx.sessionFile,
    ...(owner ? { owner } : {}),
  };
  const opened = await callOp(rawPath, host, () => host.workspaceOps.openFile(request));
  try {
    if (opened.info.size > MAX_SHOW_IMAGE_INPUT_BYTES) {
      throw new Error(`Cannot show ${rawPath}: the file is too large (${megabytes(opened.info.size)}; the limit is ${megabytes(MAX_SHOW_IMAGE_INPUT_BYTES)}).`);
    }
    const chunks: Buffer[] = [];
    let offset = 0;
    while (offset < opened.info.size) {
      if (ctx.signal?.aborted) throw new Error("show_image was cancelled.");
      const length = Math.min(LINK_LIMITS.pieceBytes, opened.info.size - offset);
      const chunk = await callOp(rawPath, host, () => host.workspaceOps.readFileChunk(opened.id, offset, length));
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      if (buffer.length === 0) throw new Error(`Cannot read ${rawPath}: the file changed while it was being read.`);
      chunks.push(buffer);
      offset += buffer.length;
    }
    return { rawPath, path: target, name: shownImageName(absolutePath), bytes: Buffer.concat(chunks, offset) };
  } finally {
    await host.workspaceOps.closeFile(opened.id).catch(() => {});
  }
}

function isAnimatedGif(bytes: Buffer): boolean {
  if (bytes.indexOf("NETSCAPE2.0") >= 0 || bytes.indexOf("ANIMEXTS1.0") >= 0) return true;
  let frames = 0;
  for (let index = 0; index + 2 < bytes.length; index++) {
    if (bytes[index] === 0x21 && bytes[index + 1] === 0xf9 && bytes[index + 2] === 0x04) {
      frames += 1;
      if (frames > 1) return true;
    }
  }
  return false;
}

export interface PreparedShownImage {
  name: string;
  bytes: Buffer;
  base64: string;
  mimeType: string;
  width: number;
  height: number;
  /** Extra line the tool result text carries (e.g. an animated GIF reduced to its first frame). */
  note?: string;
}

async function encodeWebp(
  input: Buffer,
  width: number,
  height: number,
  side: number,
  quality: number,
): Promise<{ bytes: Buffer; width: number; height: number }> {
  const longest = Math.max(width, height);
  const scale = side < longest ? side / longest : 1;
  const targetWidth = Math.max(1, Math.round(width * scale));
  const targetHeight = Math.max(1, Math.round(height * scale));
  const image = new Bun.Image(input);
  if (scale < 1) image.resize(targetWidth, targetHeight, { fit: "fill" });
  const output = image.webp({ quality });
  const bytes = Buffer.from(await output.bytes());
  return {
    bytes,
    width: output.width > 0 ? output.width : targetWidth,
    height: output.height > 0 ? output.height : targetHeight,
  };
}

function prepared(name: string, bytes: Buffer, mimeType: string, width: number, height: number, note?: string): PreparedShownImage {
  return { name, bytes, base64: bytes.toString("base64"), mimeType, width, height, ...(note ? { note } : {}) };
}

/**
 * Validate and prepare one image for the tool result: PNG/JPEG/GIF/WebP magic bytes, at most 2048 px on
 * the long side (animated GIFs up to 1 MiB stay untouched; larger ones are shown as their first frame),
 * compressed to WebP until it fits `maxBytes` (the per-call result budget). Throws a message fragment
 * starting with the reason ("not a PNG, ...").
 */
export async function prepareShownImage(name: string, input: Buffer, maxBytes = MAX_SHOW_IMAGE_RESULT_BYTES): Promise<PreparedShownImage> {
  if (input.length > MAX_SHOW_IMAGE_INPUT_BYTES) {
    throw new Error(`the file is too large (${megabytes(input.length)}; the limit is ${megabytes(MAX_SHOW_IMAGE_INPUT_BYTES)})`);
  }
  const mimeType = imageMimeType(input);
  if (!mimeType) throw new Error("not a PNG, JPEG, GIF or WebP image");
  let width = 0;
  let height = 0;
  try {
    const meta = await new Bun.Image(input).metadata();
    width = meta.width;
    height = meta.height;
  } catch {
    throw new Error("could not be decoded as an image");
  }
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error("could not be decoded as an image");
  }
  let note: string | undefined;
  const animatedGif = mimeType === "image/gif" && isAnimatedGif(input);
  if (animatedGif) {
    if (input.length <= MAX_SHOW_IMAGE_ANIMATED_GIF_BYTES && input.length <= maxBytes) {
      return prepared(name, input, mimeType, width, height);
    }
    note = input.length > MAX_SHOW_IMAGE_ANIMATED_GIF_BYTES
      ? `${name} is an animated GIF larger than ${megabytes(MAX_SHOW_IMAGE_ANIMATED_GIF_BYTES)}, so only its first frame is shown.`
      : `${name} is an animated GIF that does not fit with the other images, so only its first frame is shown.`;
  }
  const longest = Math.max(width, height);
  if (!animatedGif && longest <= MAX_SHOW_IMAGE_SIDE && input.length <= maxBytes) {
    return prepared(name, input, mimeType, width, height);
  }
  const startSide = Math.min(MAX_SHOW_IMAGE_SIDE, longest);
  const sides = [startSide, ...[1600, 1280, 1024, 768, 512].filter((side) => side < startSide)];
  for (const side of sides) {
    for (const quality of [85, 70, 55, 40]) {
      let encoded: { bytes: Buffer; width: number; height: number };
      try {
        encoded = await encodeWebp(input, width, height, side, quality);
      } catch {
        continue;
      }
      if (encoded.bytes.length <= maxBytes) {
        return prepared(name, encoded.bytes, "image/webp", encoded.width, encoded.height, note);
      }
    }
  }
  throw new Error(`could not be compressed under ${megabytes(maxBytes)} to show it`);
}

export interface ShowImageToolOutput {
  text: string;
  images: Array<{ name: string; data: string; mimeType: string; width: number; height: number }>;
  captions?: string[];
  caption?: string;
}

/** Run show_image for one call: validate arguments, read each file on the session's host, prepare its image. */
export async function executeShowImageTool(host: Host, ctx: ShowImageExecutionContext, args: unknown): Promise<ShowImageToolOutput> {
  const request = parseShowImageArgs(args);
  const budget = request.paths.length === 1 ? MAX_SHOW_IMAGE_RESULT_BYTES : Math.floor(MAX_SHOW_IMAGE_RESULT_BYTES / request.paths.length);
  const images: ShowImageToolOutput["images"] = [];
  const lines: string[] = [];
  const notes: string[] = [];
  for (const rawPath of request.paths) {
    const file = await readShownImageFile(host, ctx, rawPath);
    let image: PreparedShownImage;
    try {
      image = await prepareShownImage(file.name, file.bytes, budget);
    } catch (error) {
      const reason = messageOf(error).replace(/\.$/, "");
      throw new Error(`Cannot show ${rawPath}: ${reason}.`);
    }
    images.push({ name: file.name, data: image.base64, mimeType: image.mimeType, width: image.width, height: image.height });
    lines.push(formatShownImageLine(file.name, image.width, image.height));
    if (image.note) notes.push(image.note);
  }
  return {
    text: [...lines, ...notes].join("\n"),
    images,
    ...(request.captions ? { captions: request.captions } : {}),
    ...(request.caption ? { caption: request.caption } : {}),
  };
}
