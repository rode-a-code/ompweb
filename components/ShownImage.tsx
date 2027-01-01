"use client";

import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/lib/i18n";
import { readShownImageResult, type ShownImageEntry } from "@/lib/shown-images";
import type { ToolCallContent, ToolResultMessage } from "@/lib/types";
import { ImageLightbox, collectLightboxItems, type ImageLightboxItem } from "./ImageLightbox";

interface ShownViewer {
  images: ImageLightboxItem[];
  index: number;
}

/** The transcript card for one `show_image` call: the image(s) at column width, caption below, no tool-card chrome. */
export function ShownImage({ block, result }: { block: ToolCallContent; result?: ToolResultMessage }) {
  const { t } = useI18n();
  // Frozen when opened: a later result update must not swap the image under the open viewer.
  const [viewer, setViewer] = useState<ShownViewer | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const running = !result || result.partial === true;
  const info = useMemo(() => readShownImageResult(running ? undefined : result, block.input), [block.input, result, running]);
  const images = info.images;

  useEffect(() => {
    setViewer(null);
  }, [block.toolCallId]);

  if (running) {
    return (
      <div className="shown-image-card">
        <div className="shown-image-placeholder" role="status" aria-label={t("shownImage.loading")}>
          <span>{t("shownImage.loading")}</span>
        </div>
      </div>
    );
  }

  if (info.error || images.length === 0) {
    const reason = info.error ?? t("shownImage.noImage");
    return (
      <div className="shown-image-card">
        <div className="shown-image-error" role="alert">{t("shownImage.failed", { reason })}</div>
      </div>
    );
  }

  return (
    <div className="shown-image-card">
      {images.map((image, index) => (
        <div className="shown-image-figure" key={`${block.toolCallId}:${index}`}>
          <ShownImageFigure
            image={image}
            groupCaption={info.caption}
            onOpen={(trigger) => {
              triggerRef.current = trigger;
              setViewer(collectLightboxItems(trigger, {
                images: images.map((entry) => ({
                  src: entry.src,
                  alt: entry.name,
                  ...(entry.caption ? { caption: entry.caption } : {}),
                  ...(info.caption ? { groupCaption: info.caption } : {}),
                })),
                index,
              }));
            }}
            openLabel={t("imagePreview.openWithAlt", { alt: image.name })}
          />
          {image.caption && <p className="shown-image-caption">{image.caption}</p>}
        </div>
      ))}
      {info.caption && <p className="shown-image-caption">{info.caption}</p>}
      {viewer && typeof document !== "undefined" && createPortal(
        <ImageLightbox
          images={viewer.images}
          initialIndex={viewer.index}
          returnFocus={triggerRef.current}
          onClose={() => setViewer(null)}
        />,
        document.body,
      )}
    </div>
  );
}

function ShownImageFigure({ image, groupCaption, onOpen, openLabel }: {
  image: ShownImageEntry;
  groupCaption?: string;
  onOpen: (trigger: HTMLButtonElement) => void;
  openLabel: string;
}) {
  // Reserve the box from the tool result's dimensions so the image does not jump the transcript when it loads.
  const style: CSSProperties = {
    aspectRatio: image.width && image.height ? `${image.width} / ${image.height}` : undefined,
  };
  return (
    <button
      type="button"
      className="shown-image-open"
      data-lightbox-item=""
      data-lightbox-src={image.src}
      data-lightbox-alt={image.name}
      data-lightbox-caption={image.caption}
      data-lightbox-group-caption={groupCaption}
      onClick={(event) => onOpen(event.currentTarget)}
      aria-label={openLabel}
    >
      <img src={image.src} alt={image.name} loading="lazy" style={style} />
    </button>
  );
}
