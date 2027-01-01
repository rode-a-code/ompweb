"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ImgHTMLAttributes } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, Download, ImageOff, Maximize } from "lucide-react";
import { useI18n } from "@/lib/i18n";

const ZOOM_MAX = 8;
/** Lowest zoom when the fitted size is larger; big images can go below it down to their fit. */
const ZOOM_FLOOR = 0.1;
const ZOOM_FACTOR = 1.25;

interface Size { width: number; height: number }

/** Scale that fits `image` inside `box`; never above 1, so small images keep their real size. */
export function fitZoom(image: Size, box: Size): number {
  if (image.width <= 0 || image.height <= 0 || box.width <= 0 || box.height <= 0) return 1;
  return Math.min(1, box.width / image.width, box.height / image.height);
}

/** One zoom step in or out, clamped to [min(fit, 10%), 800%]. */
export function stepZoom(zoom: number, direction: 1 | -1, fit: number): number {
  const next = direction > 0 ? zoom * ZOOM_FACTOR : zoom / ZOOM_FACTOR;
  return Math.min(ZOOM_MAX, Math.max(Math.min(fit, ZOOM_FLOOR), next));
}

interface ClickableImageProps extends Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> {
  /** Image source: string URL (data:, http(s):, blob:, /api/files/...) or Blob. */
  src: ImgHTMLAttributes<HTMLImageElement>["src"];
  /** Larger image for the lightbox when `src` is only a preview. */
  fullSrc?: string;
}

/**
 * Click-to-preview image: renders the thumbnail inline and opens a full-screen
 * lightbox with zoom controls on click. Accepts any img props (style, className,
 * width, ...) and forwards them to the thumbnail element.
 *
 * Blob sources (part of React 19's img-src union) render through a managed
 * object URL that is revoked when the source changes or the component unmounts
 * — the same mechanism React's experimental `enableSrcObject` will use natively.
 */
export function ClickableImage({ src, fullSrc, alt, ...imgProps }: ClickableImageProps) {
  const { t } = useI18n();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [viewer, setViewer] = useState<{ images: ImageLightboxItem[]; index: number } | null>(null);
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const { onError: onImgError, onLoad: onImgLoad, ...restImgProps } = imgProps;

  useEffect(() => {
    if (typeof src === "string" || src === undefined) {
      setObjectUrl(null);
      return;
    }
    const url = URL.createObjectURL(src);
    setObjectUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [src]);

  const resolvedSrc = typeof src === "string" ? src : objectUrl ?? "";
  const failed = resolvedSrc !== "" && failedSrc === resolvedSrc;
  const retry = useCallback(() => {
    setFailedSrc(null);
    setAttempt((value) => value + 1);
  }, []);

  useEffect(() => {
    if (!failed) return;
    // The saved offline copy keeps media URLs; retry the load once the browser is back online.
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [failed, retry]);

  // Never render a broken clickable thumbnail for a missing source.
  if (!resolvedSrc) return null;

  /*
    Portal to <body>: a linked markdown image (`[![alt](img)](url)`) would
    otherwise keep the dialog inside the anchor, so clicks on the viewer
    (zoom, close) would bubble into anchor navigation. The dialog only
    renders when `viewer` is set, which is strictly client-side — the
    short-circuit keeps `document.body` off the SSR path.
  */
  const lightbox = viewer && createPortal(
    <ImageLightbox
      images={viewer.images}
      initialIndex={viewer.index}
      returnFocus={triggerRef.current}
      onClose={() => setViewer(null)}
    />,
    document.body,
  );

  if (failed) {
    return (
      <>
        <button
          type="button"
          className="image-unavailable"
          onClick={retry}
          aria-label={t("imagePreview.retry")}
          title={t("imagePreview.retry")}
          style={{
            display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 6,
            width: 120, height: 96, maxWidth: "100%", minWidth: 44, minHeight: 44, padding: 6, boxSizing: "border-box",
            border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg-subtle)",
            color: "var(--text-dim)", fontSize: 11, lineHeight: 1.35, textAlign: "center", cursor: "pointer",
          }}
        >
          <ImageOff size={18} strokeWidth={1.8} aria-hidden="true" />
          <span>{t("imagePreview.unavailable")}</span>
        </button>
        {lightbox}
      </>
    );
  }

  const lightboxSrc = fullSrc ?? resolvedSrc;
  const lightboxAlt = alt ?? "";

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="image-clickable"
        data-lightbox-item=""
        data-lightbox-src={lightboxSrc}
        data-lightbox-alt={lightboxAlt}
        onClick={(event) => {
          // Linked markdown images (`[![alt](img)](url)`) wrap this button in
          // an anchor; never let the click bubble and navigate away.
          event.preventDefault();
          event.stopPropagation();
          const trigger = event.currentTarget;
          setViewer(collectLightboxItems(trigger, { images: [{ src: lightboxSrc, alt: lightboxAlt }], index: 0 }));
        }}
        aria-label={alt ? t("imagePreview.openWithAlt", { alt }) : t("imagePreview.open")}
        title={alt ? t("imagePreview.openWithAlt", { alt }) : t("imagePreview.open")}
      >
        <img
          key={attempt}
          src={resolvedSrc}
          alt={alt ?? ""}
          loading="lazy"
          {...restImgProps}
          onError={(event) => {
            setFailedSrc(resolvedSrc);
            onImgError?.(event);
          }}
          onLoad={(event) => {
            setFailedSrc(null);
            onImgLoad?.(event);
          }}
        />
      </button>
      {lightbox}
    </>
  );
}

export interface ImageLightboxItem {
  src: string;
  alt: string;
  /** The image's own caption (a show_image call's `captions[i]`). */
  caption?: string;
  /** What the call said about all its images together. */
  groupCaption?: string;
}

const LIGHTBOX_ITEM_SELECTOR = "[data-lightbox-item]";
const LIGHTBOX_SRC_ATTR = "data-lightbox-src";
const LIGHTBOX_ALT_ATTR = "data-lightbox-alt";
const LIGHTBOX_CAPTION_ATTR = "data-lightbox-caption";
const LIGHTBOX_GROUP_CAPTION_ATTR = "data-lightbox-group-caption";

/**
 * Pictures to step through when a trigger is clicked: every image trigger in
 * the chat transcript in DOM (reading) order, resolved at click time so no
 * list is kept until needed. Outside a transcript (`[role="log"]`) the
 * caller's fallback list is used — usually just the clicked image.
 */
export function collectLightboxItems(trigger: Element, fallback: { images: ImageLightboxItem[]; index: number }): { images: ImageLightboxItem[]; index: number } {
  const scope = trigger.closest('[role="log"]');
  if (!scope) return fallback;
  const entries: { element: Element; item: ImageLightboxItem }[] = [];
  for (const element of scope.querySelectorAll(LIGHTBOX_ITEM_SELECTOR)) {
    const src = element.getAttribute(LIGHTBOX_SRC_ATTR);
    if (!src) continue;
    const caption = element.getAttribute(LIGHTBOX_CAPTION_ATTR);
    const groupCaption = element.getAttribute(LIGHTBOX_GROUP_CAPTION_ATTR);
    entries.push({
      element,
      item: {
        src,
        alt: element.getAttribute(LIGHTBOX_ALT_ATTR) ?? "",
        ...(caption ? { caption } : {}),
        ...(groupCaption ? { groupCaption } : {}),
      },
    });
  }
  const index = entries.findIndex((entry) => entry.element === trigger);
  if (index < 0) return fallback;
  return { images: entries.map((entry) => entry.item), index };
}

const DISABLED_ARROW_STYLE = { opacity: 0.35, cursor: "default" } as const;

/**
 * Full-screen image viewer, optionally stepping through several images
 * (previous/next buttons and left/right arrow keys). Rendered as a native
 * modal `<dialog>` so it always sits in the top layer, above any open dialog
 * or ask panel, and Escape closes only this viewer.
 */
export function ImageLightbox({ images, initialIndex = 0, onClose, returnFocus }: { images: ImageLightboxItem[]; initialIndex?: number; onClose: () => void; returnFocus?: HTMLElement | null }) {
  const [index, setIndex] = useState(() => Math.max(0, Math.min(images.length - 1, initialIndex)));
  const current = images[Math.max(0, Math.min(images.length - 1, index))] ?? { src: "", alt: "" };
  const { src, alt, caption, groupCaption } = current;
  const hasMany = images.length > 1;
  const canPrev = hasMany && index > 0;
  const canNext = hasMany && index < images.length - 1;
  const dialogRef = useRef<HTMLDialogElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(returnFocus ?? null);
  const swipeRef = useRef<{ x: number; y: number } | null>(null);
  const suppressClickRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // "fit" follows the window as it resizes; a number is a zoom the user chose.
  const [zoom, setZoom] = useState<number | "fit">("fit");
  const [natural, setNatural] = useState<Size | null>(null);
  // Load finished either way: a broken image is shown as the browser renders it.
  const [settled, setSettled] = useState(false);
  const [box, setBox] = useState<Size | null>(null);
  // Centre of the view as a fraction of the content, kept across a zoom change.
  const anchorRef = useRef<{ x: number; y: number } | null>(null);
  const [uiScale, setUiScale] = useState(1);
  const { t } = useI18n();
  // The name only: a caption belongs under the picture, not in the toolbar.
  const title = alt || t("imagePreview.imageTitle");

  // A different image starts fresh: fit again and forget the previous natural size.
  useEffect(() => {
    setZoom("fit");
    setNatural(null);
    setSettled(false);
    anchorRef.current = null;
  }, [src]);

  useEffect(() => {
    if (index >= images.length) setIndex(Math.max(0, images.length - 1));
  }, [images.length, index]);

  const stepImage = (delta: 1 | -1) => {
    if (!hasMany) return;
    setIndex((value) => Math.max(0, Math.min(images.length - 1, value + delta)));
  };

  useEffect(() => {
    // The viewer owns every key while open: even when focus falls to <body>
    // (or an arrow reaches its end), Escape closes only this viewer and no
    // app shortcut, chat scroll, or abort handler behind it runs.
    const onKeyDown = (event: KeyboardEvent): void => {
      const { key } = event;
      if (key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        onCloseRef.current();
        return;
      }
      if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "ArrowUp" && key !== "ArrowDown" && key !== "Home" && key !== "End") {
        event.stopPropagation();
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!hasMany) return;
      setIndex((value) => {
        if (key === "ArrowLeft") return Math.max(0, value - 1);
        if (key === "ArrowRight") return Math.min(images.length - 1, value + 1);
        if (key === "Home") return 0;
        if (key === "End") return images.length - 1;
        return value;
      });
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [hasMany, images.length]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    // Interface Scale zooms the root, so layout pixels are uiScale screen
    // pixels. Measure in screen pixels so 100% is one image pixel per pixel.
    const uiScale = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-scale")) || 1;
    setUiScale(uiScale);
    // contentRect excludes the viewport padding, so "fit" leaves the margin visible.
    const observer = new ResizeObserver(([entry]) => {
      setBox({ width: entry.contentRect.width * uiScale, height: entry.contentRect.height * uiScale });
    });
    observer.observe(viewport);
    return () => observer.disconnect();
  }, []);

  // The caption bar takes its height from the viewport, and a step to an image with another caption changes that
  // before the observer reports it: measure here, so the next image is first drawn at its own fit.
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !viewport.clientWidth) return;
    const style = getComputedStyle(viewport);
    setBox({
      width: (viewport.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)) * uiScale,
      height: (viewport.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)) * uiScale,
    });
  }, [caption, groupCaption, uiScale]);

  const ready = natural !== null && box !== null;
  const fit = ready ? fitZoom(natural, box) : 1;
  const scale = zoom === "fit" ? fit : zoom;
  const minZoom = Math.min(fit, ZOOM_FLOOR);

  const zoomTo = (next: number | "fit") => {
    const viewport = viewportRef.current;
    if (viewport) {
      anchorRef.current = {
        x: (viewport.scrollLeft + viewport.clientWidth / 2) / viewport.scrollWidth,
        y: (viewport.scrollTop + viewport.clientHeight / 2) / viewport.scrollHeight,
      };
    }
    setZoom(next);
  };

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const anchor = anchorRef.current;
    if (!viewport || !anchor) return;
    anchorRef.current = null;
    viewport.scrollLeft = anchor.x * viewport.scrollWidth - viewport.clientWidth / 2;
    viewport.scrollTop = anchor.y * viewport.scrollHeight - viewport.clientHeight / 2;
  }, [scale]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const returnTarget = returnFocusRef.current ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    dialog.showModal();

    return () => {
      document.body.style.overflow = previousOverflow;
      if (dialog.open) dialog.close();
      if (returnTarget?.isConnected) returnTarget.focus({ preventScroll: true });
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="image-lightbox-dialog"
      aria-label={t("imagePreview.viewerLabel")}
      onClick={(event) => {
        // createPortal moves the DOM to <body>, but React synthetic events
        // still bubble through the component tree: without this, clicks on
        // viewer controls would reach a wrapping anchor's onClick (mixed
        // markdown links like `[text ![img]](file)`) and open its target.
        event.stopPropagation();
      }}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <div className="image-lightbox-layout">
        <div className="image-lightbox-toolbar">
          <span className="image-lightbox-title" title={title}>{title}</span>
          <div className="image-lightbox-actions">
            {hasMany && (
              <>
                <button
                  type="button"
                  className="image-lightbox-icon-button"
                  onClick={() => stepImage(-1)}
                  aria-disabled={!canPrev}
                  style={canPrev ? undefined : DISABLED_ARROW_STYLE}
                  title={t("imagePreview.previous")}
                  aria-label={t("imagePreview.previous")}
                >
                  <ChevronLeft size={14} aria-hidden="true" />
                </button>
                <span className="image-lightbox-counter" aria-live="polite">{t("imagePreview.counter", { index: index + 1, count: images.length })}</span>
                <button
                  type="button"
                  className="image-lightbox-icon-button"
                  onClick={() => stepImage(1)}
                  aria-disabled={!canNext}
                  style={canNext ? undefined : DISABLED_ARROW_STYLE}
                  title={t("imagePreview.next")}
                  aria-label={t("imagePreview.next")}
                >
                  <ChevronRight size={14} aria-hidden="true" />
                </button>
              </>
            )}
            <div className="image-lightbox-stepper">
              <button
                type="button"
                onClick={() => zoomTo(stepZoom(scale, -1, fit))}
                disabled={!ready || scale <= minZoom}
                title={t("imagePreview.zoomOut")}
                aria-label={t("imagePreview.zoomOut")}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <path d="M5 12h14" />
                </svg>
              </button>
              <span className="image-lightbox-zoom-value" aria-hidden={!ready}>{ready ? `${Math.round(scale * 100)}%` : "…"}</span>
              <button
                type="button"
                onClick={() => zoomTo(stepZoom(scale, 1, fit))}
                disabled={!ready || scale >= ZOOM_MAX}
                title={t("imagePreview.zoomIn")}
                aria-label={t("imagePreview.zoomIn")}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <path d="M12 5v14M5 12h14" />
                </svg>
              </button>
            </div>
            <button
              type="button"
              className="image-lightbox-icon-button"
              onClick={() => zoomTo("fit")}
              aria-pressed={zoom === "fit"}
              title={t("imagePreview.fitToScreen")}
              aria-label={t("imagePreview.fitToScreen")}
            >
              <Maximize size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="image-lightbox-icon-button image-lightbox-actual-size"
              onClick={() => zoomTo(1)}
              aria-pressed={zoom === 1}
              title={t("imagePreview.actualSize")}
              aria-label={t("imagePreview.actualSize")}
            >
              1:1
            </button>
            <a
              href={src}
              download
              target="_blank"
              rel="noopener noreferrer"
              className="image-lightbox-icon-button"
              title={t("fileViewer.downloadFile")}
              aria-label={t("fileViewer.downloadFile")}
            >
              <Download size={13} aria-hidden="true" />
            </a>
            <button
              type="button"
              className="image-lightbox-icon-button"
              onClick={onClose}
              title={t("imagePreview.close")}
              aria-label={t("imagePreview.close")}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                <path d="M6 6l12 12M18 6 6 18" />
              </svg>
            </button>
          </div>
        </div>
        <div
          ref={viewportRef}
          className="image-lightbox-viewport"
          onTouchStart={(event) => {
            suppressClickRef.current = false;
            swipeRef.current = event.touches.length === 1
              ? { x: event.touches[0].clientX, y: event.touches[0].clientY }
              : null;
          }}
          onTouchEnd={(event) => {
            const start = swipeRef.current;
            swipeRef.current = null;
            if (!start || !hasMany) return;
            // While zoomed in (by the viewer or by page pinch-zoom), a drag pans instead of changing the picture.
            if (scale > fit || (window.visualViewport?.scale ?? 1) > 1.01) return;
            const touch = event.changedTouches[0];
            if (!touch) return;
            const dx = touch.clientX - start.x;
            const dy = touch.clientY - start.y;
            if (Math.abs(dx) < 40 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
            suppressClickRef.current = true;
            stepImage(dx < 0 ? 1 : -1);
          }}
          onTouchCancel={() => { swipeRef.current = null; }}
          onClick={(event) => {
            if (suppressClickRef.current) {
              suppressClickRef.current = false;
              return;
            }
            if (event.target === event.currentTarget) onClose();
          }}
        >
          <img
            src={src}
            alt={alt}
            className="image-lightbox-img"
            onLoad={(event) => {
              const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
              // Some engines report 0×0 for SVGs without an intrinsic size: show those unsized.
              if (width > 0 && height > 0) setNatural({ width, height });
              setSettled(true);
            }}
            onError={() => setSettled(true)}
            // Real layout size, not transform: scale, so a zoomed-in image
            // scrolls to every edge. Hidden until it can be sized to fit.
            style={ready
              ? { width: natural.width * scale / uiScale, height: natural.height * scale / uiScale }
              : settled ? undefined : { visibility: "hidden" }}
          />
        </div>
        {(caption || groupCaption) && (
          <div className="image-lightbox-caption">
            <div className="image-lightbox-caption-text">
              {caption && <p className="image-lightbox-caption-own">{caption}</p>}
              {groupCaption && <p className="image-lightbox-caption-group">{groupCaption}</p>}
            </div>
          </div>
        )}
      </div>
    </dialog>
  );
}
