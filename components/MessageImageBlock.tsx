import { useMemo, useState } from "react";
import { base64ImageDimensions } from "@/lib/image-dimensions";
import type { ImageContent } from "@/lib/types";
import { ClickableImage } from "./ImageLightbox";

// lib/types.ts ImageContent uses the Anthropic-style {source:{type,data,media_type,url}}
// shape; pi-ai on-disk format uses flat {data, mimeType} — handle both.
export function imageBlockSrc(img: ImageContent): string {
  if (img.url) return img.url;
  const flat = img as unknown as { data?: string; mimeType?: string };
  return img.source
    ? img.source.type === "base64"
      ? `data:${img.source.media_type};base64,${img.source.data}`
      : img.source.url ?? ""
    : flat.data
      ? `data:${flat.mimeType};base64,${flat.data}`
      : "";
}

/** The longest side of a picture in a message; also its reserved height while its size is unknown. */
const MESSAGE_IMAGE_MAX_HEIGHT = 240;

/** One image block in a message: lazy 480px thumbnail in the transcript, original only in the viewer. Its box has the
 * final size from the first frame: a picture that grows or shrinks on loading moves the chat. */
export function MessageImageBlock({ img, onLoad, border }: { img: ImageContent; onLoad?: () => void; border: string }) {
  const [loaded, setLoaded] = useState(false);
  const mediaUrl = img.url || undefined;
  const { width, height, data } = img;
  const size = useMemo(() => width && height ? { width, height } : data ? base64ImageDimensions(data) : null, [width, height, data]);
  const src = mediaUrl ? `${mediaUrl}?thumb=1` : imageBlockSrc(img);
  if (!src) return null;
  const scale = size ? Math.min(1, MESSAGE_IMAGE_MAX_HEIGHT / size.width, MESSAGE_IMAGE_MAX_HEIGHT / size.height) : 1;
  const reserve = !size && !loaded;
  return (
    <div style={{ height: reserve ? MESSAGE_IMAGE_MAX_HEIGHT : undefined, minWidth: reserve ? 96 : undefined, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <ClickableImage
        src={src}
        fullSrc={mediaUrl}
        alt=""
        onLoad={() => {
          setLoaded(true);
          onLoad?.();
        }}
        loading="lazy"
        decoding="async"
        style={{
          ...(size ? { width: Math.round(size.width * scale), aspectRatio: `${size.width} / ${size.height}`, maxWidth: "100%" } : { maxWidth: MESSAGE_IMAGE_MAX_HEIGHT }),
          maxHeight: MESSAGE_IMAGE_MAX_HEIGHT, borderRadius: 6, objectFit: "contain", display: "block", border,
        }}
      />
    </div>
  );
}
