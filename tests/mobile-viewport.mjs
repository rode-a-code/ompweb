// Phone-viewport stubs shared by the soft-keyboard tests. Import AFTER
// `tests/setup-dom.mjs`: Testing Library binds to the document it finds.
const { act } = await import("@testing-library/react/pure.js");
const { MOBILE_QUERY } = await import("../hooks/useIsMobile.ts");

/** Stubs the media queries the layout reads: `fine` is a mouse/trackpad
 * primary pointer, `narrow` the shared phone-width breakpoint. Neither means a
 * touch screen. Returns the restore function. */
export function stubMedia({ fine = false, narrow = false } = {}) {
  const original = window.matchMedia;
  window.matchMedia = (query) => ({
    matches: query === "(pointer: fine)" ? fine : query === MOBILE_QUERY ? narrow : false,
    addEventListener() {},
    removeEventListener() {},
  });
  return () => {
    if (original) window.matchMedia = original;
    else delete window.matchMedia;
  };
}

/** A resizable viewport like the phone's: `visualViewport` is a real event
 * target, so listeners on it are exercised. `layout: false` is a keyboard laid
 * over the page (only the visual viewport shrinks); the default is
 * `interactive-widget: resizes-content`, which shrinks both. `visual: false`
 * removes the API (SSR, old browsers). */
export function stubViewport({ height = 800, width = 360, visual = true } = {}) {
  const keys = ["innerHeight", "innerWidth", "visualViewport"];
  const saved = keys.map((key) => [key, Object.getOwnPropertyDescriptor(window, key)]);
  const set = (key, value) => Object.defineProperty(window, key, { configurable: true, value });
  set("innerHeight", height);
  set("innerWidth", width);
  let viewport = null;
  if (visual) {
    viewport = new window.EventTarget();
    viewport.height = height;
    set("visualViewport", viewport);
  } else {
    delete window.visualViewport;
  }
  return {
    full: height,
    /** Changes the heights without telling the page: only a poll can notice. */
    silent(next) {
      if (viewport) viewport.height = next;
      set("innerHeight", next);
    },
    resize(next, { layout = true, width: nextWidth } = {}) {
      if (nextWidth !== undefined) set("innerWidth", nextWidth);
      if (viewport) viewport.height = next;
      if (layout) set("innerHeight", next);
      act(() => {
        viewport?.dispatchEvent(new window.Event("resize"));
        if (layout || !viewport) window.dispatchEvent(new window.Event("resize"));
      });
    },
    restore() {
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(window, key, descriptor);
        else delete window[key];
      }
    },
  };
}

/** A touch-first device at phone width (360 x 800 unless told otherwise).
 * `restore()` undoes the media and viewport stubs. */
export function stubPhone(options) {
  const restoreMedia = stubMedia({ narrow: true });
  const viewport = stubViewport(options);
  return {
    ...viewport,
    restore() {
      viewport.restore();
      restoreMedia();
    },
  };
}

/** A mouse-driven desktop window (1280 x 800 unless told otherwise). */
export function stubDesktop(options) {
  const restoreMedia = stubMedia({ fine: true });
  const viewport = stubViewport({ width: 1280, ...options });
  return {
    ...viewport,
    restore() {
      viewport.restore();
      restoreMedia();
    },
  };
}

/** Raises the keyboard on a phone stub: focuses `field`, then shrinks the viewport. */
export function openKeyboard(phone, field, height = 400) {
  act(() => field.focus());
  phone.resize(height);
}
