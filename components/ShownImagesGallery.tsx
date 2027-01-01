"use client";

import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Image as ImageIcon, X } from "lucide-react";
import { useModalDialog } from "@/hooks/useModalDialog";
import { useI18n } from "@/lib/i18n";
import { collectShownImageGallery, type ShownImageGalleryItem } from "@/lib/shown-images";
import { isRecord } from "@/lib/type-guards";
import type { AgentMessage } from "@/lib/types";
import { ImageLightbox } from "./ImageLightbox";

export function formatShownImageTime(timestamp: number | null, locale: string): string {
  if (timestamp === null || !Number.isFinite(timestamp)) return "";
  const date = new Date(timestamp);
  try {
    return date.toLocaleString(locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  } catch {
    return date.toISOString();
  }
}

interface FetchedState {
  sessionId: string | null;
  images: ShownImageGalleryItem[];
}
const EMPTY_ITEMS: ShownImageGalleryItem[] = [];

function galleryItemKey(item: ShownImageGalleryItem): string {
  return `${item.toolCallId}\0${item.src}\0${item.name}`;
}

/** The client's loaded transcript images first (newest), then any older images only the full history has. */
export function mergeShownImages(loaded: readonly ShownImageGalleryItem[], full: readonly ShownImageGalleryItem[]): ShownImageGalleryItem[] {
  if (full.length === 0) return [...loaded];
  const seen = new Set(loaded.map(galleryItemKey));
  return [...loaded, ...full.filter((item) => !seen.has(galleryItemKey(item)))];
}

/**
 * `images`: the loaded transcript's shown images (newest first) merged with the full history.
 * The full-history fetch runs only while the gallery is open (`open`), once per open, and a failed refresh
 * keeps the previous result.
 */
export function useSessionShownImages(
  sessionId: string | null,
  open: boolean,
  loadedImages: readonly ShownImageGalleryItem[] = EMPTY_ITEMS,
): { images: ShownImageGalleryItem[]; loading: boolean } {
  const [fetched, setFetched] = useState<FetchedState>({ sessionId: null, images: [] });
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!open || !sessionId) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/context?deferThinking=1&deferMedia=1&deferBodies=1&shown=1&includePreCompaction=1`,
      { signal: controller.signal },
    )
      .then(async (response): Promise<unknown> => (response.ok ? await response.json() : null))
      .then((data) => {
        if (controller.signal.aborted) return;
        const context = isRecord(data) && isRecord(data.context) ? data.context : null;
        if (!context || !Array.isArray(context.messages)) {
          // A failed or unreadable refresh keeps the list that was already shown.
          setLoading(false);
          return;
        }
        const entryIds = Array.isArray(context.entryIds) ? context.entryIds.filter((id): id is string => typeof id === "string") : [];
        setFetched({ sessionId, images: collectShownImageGallery(context.messages as AgentMessage[], entryIds) });
        setLoading(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [open, sessionId]);

  const images = useMemo(() => {
    const full = fetched.sessionId === sessionId ? fetched.images : EMPTY_ITEMS;
    return mergeShownImages(loadedImages, full);
  }, [loadedImages, fetched, sessionId]);
  return { images, loading };
}

interface ViewerState {
  images: ShownImageGalleryItem[];
  index: number;
}

/** The session's shown-image gallery: newest first, caption and time, tap opens the lightbox through all of them. */
export function ShownImagesGallery({ open, sessionId, loadedImages = EMPTY_ITEMS, onClose }: {
  open: boolean;
  sessionId: string | null;
  loadedImages?: readonly ShownImageGalleryItem[];
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const { images, loading } = useSessionShownImages(sessionId, open, loadedImages);
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);
  const panelRef = useModalDialog<HTMLDivElement>({ onClose, active: open && portalTarget !== null });
  // Snapshot of the list while the viewer is open: a refresh adding newer images must not change what is being viewed.
  const [viewer, setViewer] = useState<ViewerState | null>(null);
  useEffect(() => {
    if (open && typeof document !== "undefined") setPortalTarget(document.body);
  }, [open]);
  useEffect(() => {
    if (!open) setViewer(null);
  }, [open]);
  useEffect(() => {
    setViewer(null);
  }, [sessionId]);
  const viewerImages = useMemo(
    () => viewer ? viewer.images.map((image) => ({
      src: image.src,
      alt: image.name,
      ...(image.caption ? { caption: image.caption } : {}),
      ...(image.groupCaption ? { groupCaption: image.groupCaption } : {}),
    })) : [],
    [viewer],
  );
  if (!open || !portalTarget) return null;
  return (
    <>
      {createPortal(
        <div
          className="shown-gallery-backdrop animate-fade-in"
          onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
          style={{ position: "fixed", inset: 0, zIndex: 1002, display: "flex", alignItems: "center", justifyContent: "center", background: "var(--overlay-backdrop)" }}
        >
          <div
            ref={panelRef}
            className="shown-gallery-panel animate-scale-in"
            role="dialog"
            aria-modal="true"
            aria-label={t("shownImages.galleryTitle")}
            tabIndex={-1}
            style={{
              width: "min(720px, calc(100vw - 16px))",
              maxHeight: "calc(100dvh - 16px)",
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
              background: "var(--bg)",
              border: "1px solid var(--border)",
              borderRadius: "var(--radius-modal)",
              boxShadow: "var(--shadow-modal)",
              outline: "none",
            }}
          >
            <header className="shown-gallery-header">
              <div style={{ minWidth: 0, flex: 1 }}>
                <div className="shown-gallery-title">
                  <ImageIcon size={15} strokeWidth={1.8} aria-hidden="true" />
                  <span>{t("shownImages.galleryTitle")}</span>
                </div>
                <div className="shown-gallery-subtitle">{t("shownImages.galleryCount", { count: images.length })}</div>
              </div>
              <button
                type="button"
                className="shown-gallery-close ui-focus-ring"
                onClick={onClose}
                title={t("shownImages.close")}
                aria-label={t("shownImages.close")}
              >
                <X size={16} strokeWidth={1.8} aria-hidden="true" />
              </button>
            </header>
            <div className="shown-gallery-body">
              {loading && <div className="shown-gallery-loading" role="status">{t("shownImages.loading")}</div>}
              {images.length === 0 ? (
                !loading && <p className="shown-gallery-empty">{t("shownImages.empty")}</p>
              ) : (
                <div className="shown-gallery-grid">
                  {images.map((image, index) => {
                    const time = formatShownImageTime(image.timestamp, locale);
                    return (
                      <figure key={`${image.toolCallId}:${image.src}:${index}`} className="shown-gallery-item">
                        <button
                          type="button"
                          className="shown-gallery-open"
                          onClick={() => setViewer({ images: [...images], index })}
                          aria-label={t("shownImages.openImage", { name: image.name })}
                        >
                          <img
                            src={image.src}
                            alt={image.name}
                            loading="lazy"
                            style={{ aspectRatio: image.width && image.height ? `${image.width} / ${image.height}` : undefined }}
                          />
                        </button>
                        <figcaption className="shown-gallery-meta">
                          <span className="shown-gallery-caption">{image.caption || image.groupCaption || image.name}</span>
                          {time && <time className="shown-gallery-time" dateTime={new Date(image.timestamp ?? 0).toISOString()}>{time}</time>}
                        </figcaption>
                      </figure>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>,
        portalTarget,
      )}
      {viewer && createPortal(
        <ImageLightbox
          images={viewerImages}
          initialIndex={viewer.index}
          onClose={() => setViewer(null)}
        />,
        document.body,
      )}
    </>
  );
}
