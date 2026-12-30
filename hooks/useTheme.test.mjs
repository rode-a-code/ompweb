import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach } from "node:test";
const { act, cleanup, renderHook } = await import("@testing-library/react/pure.js");

const { nextThemePreference, resolveTheme, isDarkTheme, ALL_THEMES, useTheme } = await import("./useTheme.ts");

afterEach(cleanup);

test("cycles explicit and system theme preferences", () => {
  assert.equal(nextThemePreference("light"), "dark");
  assert.equal(nextThemePreference("dark"), "omp");
  assert.equal(nextThemePreference("omp"), "system");
  assert.equal(nextThemePreference("system"), "light");
});

test("resolves system theme from the operating system preference", () => {
  assert.equal(resolveTheme("system", true), "dark");
  assert.equal(resolveTheme("system", false), "light");
});

test("resolves the omp theme independently of the operating system preference", () => {
  assert.equal(resolveTheme("omp", true), "omp");
  assert.equal(resolveTheme("omp", false), "omp");
});

test("correctly classifies light and dark themes", () => {
  // List membership drives the switcher's columns and the `dark` class; each entry's mode must agree with it.
  for (const theme of ALL_THEMES) {
    assert.equal(isDarkTheme(theme.id), theme.mode === "dark", `${theme.id} should be ${theme.mode}`);
  }
  assert.equal(new Set(ALL_THEMES.map((theme) => theme.id)).size, ALL_THEMES.length, "theme ids are unique");
});

test("resolves custom themes directly", () => {
  assert.equal(resolveTheme("dracula"), "dracula");
  assert.equal(resolveTheme("nord"), "nord");
  assert.equal(resolveTheme("catppuccin-latte"), "catppuccin-latte");
  assert.equal(resolveTheme("tokyo-night"), "tokyo-night");
  assert.equal(resolveTheme("claude"), "claude");
  assert.equal(resolveTheme("messenger"), "messenger");
  assert.equal(resolveTheme("daylight"), "daylight");
});

test("nextThemePreference toggles custom dark themes to light and custom light themes to dark", () => {
  assert.equal(nextThemePreference("dracula"), "light");
  assert.equal(nextThemePreference("nord"), "light");
  assert.equal(nextThemePreference("tokyo-night"), "light");
  assert.equal(nextThemePreference("catppuccin-latte"), "dark");
  assert.equal(nextThemePreference("one-light"), "dark");
  assert.equal(nextThemePreference("claude"), "light");
  assert.equal(nextThemePreference("messenger"), "light");
  assert.equal(nextThemePreference("daylight"), "dark");
});

test("each theme's browser chrome color is its CSS --bg-panel, the top bar's color", async () => {
  // The pre-paint script reads the CSS and the hook reads the table: a mismatch
  // flickers the status bar after hydration and sends a stale manifest color.
  const css = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  for (const { id, panel } of ALL_THEMES) {
    const selector = id === "light" ? ":root" : id === "omp" ? "html.omp" : `html.theme-${id}`;
    // The first `:root` block holds the self-hosted font variables; take the one that sets --bg-panel.
    const match = css.match(new RegExp(`(^|, )${selector.replace(".", "\\.")} \\{[^}]*--bg-panel:\\s*(#[0-9A-Fa-f]{6})`, "m"));
    assert.equal(match?.[2].toUpperCase(), panel, id);
  }
});

// A theme the pre-paint script does not know paints as omp on load and flips after hydration.
test("the pre-paint script applies every theme of the list as the hook will after hydration", async (t) => {
  const html = await readFile(new URL("../app/index.html", import.meta.url), "utf8");
  const source = html.match(/<script>([^<]*getItem\("omp-theme"\)[^<]*)<\/script>/)?.[1];
  assert.ok(source, "the pre-paint theme script is in app/index.html");
  const prepaint = new Function(source);
  const root = document.documentElement;
  const original = { class: root.getAttribute("class"), theme: root.getAttribute("data-theme"), preference: localStorage.getItem("omp-theme") };
  t.after(() => {
    for (const [attribute, value] of [["class", original.class], ["data-theme", original.theme]]) {
      if (value === null) root.removeAttribute(attribute);
      else root.setAttribute(attribute, value);
    }
    if (original.preference === null) localStorage.removeItem("omp-theme");
    else localStorage.setItem("omp-theme", original.preference);
  });
  const paint = (preference) => {
    localStorage.setItem("omp-theme", preference);
    root.removeAttribute("class");
    root.removeAttribute("data-theme");
    prepaint();
  };
  for (const { id } of ALL_THEMES) {
    paint(id);
    assert.equal(root.getAttribute("data-theme"), id, `${id} before hydration`);
    const expected = id === "omp" ? ["omp"] : [...(isDarkTheme(id) ? ["dark"] : []), `theme-${id}`];
    assert.deepEqual([...root.classList].sort(), expected.sort(), `${id} classes before hydration`);
  }
  paint("system");
  assert.equal(root.getAttribute("data-theme"), "light", "system follows the OS, light here, before hydration");
  paint("no-such-theme");
  assert.equal(root.getAttribute("data-theme"), "omp", "an unknown stored theme falls back to omp");
});

function luminance(hex) {
  const [r, g, b] = [1, 3, 5]
    .map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255)
    .map((channel) => (channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(foreground, background) {
  const [hi, lo] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (hi + 0.05) / (lo + 0.05);
}

/** Custom properties of one rule of globals.css, by its selector. */
function palette(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const body = css.match(new RegExp(`${escaped} \\{([^}]*)\\}`))?.[1];
  assert.ok(body, `${selector} rule in globals.css`);
  return Object.fromEntries([...body.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()]));
}

test("Claude, Messenger and Daylight keep WCAG AA (4.5:1) for text, links and status colours", async () => {
  const css = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  const surfaces = ["--bg", "--bg-panel"];
  const status = ["--status-error", "--status-success", "--status-warning", "--status-modified", "--status-renamed"];
  const assertReadable = (theme, foreground, background, label) => {
    const ratio = contrast(foreground, background);
    assert.ok(ratio >= 4.5, `${theme}: ${label} ${foreground} on ${background} is ${ratio.toFixed(2)}:1`);
  };
  for (const id of ["claude", "messenger", "daylight"]) {
    const vars = palette(css, `html[data-theme="${id}"], html.theme-${id}`);
    for (const foreground of ["--text", "--text-muted", "--text-dim", "--accent", ...status]) {
      for (const background of surfaces) assertReadable(id, vars[foreground], vars[background], `${foreground} on ${background}`);
    }
    assertReadable(id, vars["--on-accent"], vars["--accent-strong"], "on-accent on accent-strong");
    assertReadable(id, vars["--text"], vars["--user-bg"], "text on user-bg");
  }
  // Messenger's bubble is its accent blue: every text colour read inside it takes these overrides.
  const bubble = palette(css, 'html:is([data-theme="messenger"], .theme-messenger) .chat-message-card.chat-user-bubble');
  const messenger = palette(css, 'html[data-theme="messenger"], html.theme-messenger');
  for (const name of ["--text", "--text-muted", "--text-dim", "--accent"]) {
    assertReadable("messenger bubble", bubble[name], messenger["--user-bg"], `${name} on the bubble`);
  }
});

test("browser chrome follows the selected theme and only follows OS changes in system mode", async (t) => {
  const root = document.documentElement;
  const originalClass = root.getAttribute("class");
  const originalTheme = root.getAttribute("data-theme");
  const originalPreference = localStorage.getItem("omp-theme");
  const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
  const meta = document.createElement("meta");
  meta.name = "theme-color";
  meta.content = "#000000";
  document.head.append(meta);
  const manifest = document.createElement("link");
  manifest.rel = "manifest";
  manifest.href = "/api/manifest";
  document.head.append(manifest);
  root.className = "keep-layout dark theme-nord";
  localStorage.setItem("omp-theme", "dracula");

  const media = Object.assign(new window.EventTarget(), { matches: false });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query) => query === "(prefers-color-scheme: dark)" ? media : { matches: false },
  });
  t.after(() => {
    cleanup();
    meta.remove();
    manifest.remove();
    for (const [attribute, value] of [["class", originalClass], ["data-theme", originalTheme]]) {
      if (value === null) root.removeAttribute(attribute);
      else root.setAttribute(attribute, value);
    }
    if (originalPreference === null) localStorage.removeItem("omp-theme");
    else localStorage.setItem("omp-theme", originalPreference);
    if (originalMatchMedia) Object.defineProperty(window, "matchMedia", originalMatchMedia);
    else delete window.matchMedia;
  });

  let hook = renderHook(() => useTheme());
  const assertTheme = (theme, color, dark, classes, preference = theme) => {
    assert.equal(hook.result.current.theme, theme);
    assert.equal(hook.result.current.preference, preference);
    assert.equal(hook.result.current.isDark, dark);
    assert.equal(root.getAttribute("data-theme"), theme);
    assert.deepEqual([...root.classList].sort(), ["keep-layout", ...classes].sort());
    assert.equal(meta.getAttribute("content"), color);
    assert.match(document.cookie, new RegExp(`(^|; )omp-theme-color=${color.slice(1)}(;|$)`));
    // A new href makes Chrome drop its cached manifest and refetch the new color.
    assert.equal(manifest.getAttribute("href"), `/api/manifest?theme=${color.slice(1)}`);
    assert.equal(localStorage.getItem("omp-theme"), preference);
  };
  const changeOS = async (dark) => {
    await act(() => {
      media.matches = dark;
      media.dispatchEvent(new window.Event("change"));
    });
  };

  assertTheme("dracula", "#21222C", true, ["dark", "theme-dracula"]);
  await changeOS(true);
  assertTheme("dracula", "#21222C", true, ["dark", "theme-dracula"]);
  await act(() => hook.result.current.setTheme("catppuccin-latte"));
  assertTheme("catppuccin-latte", "#E6E9EF", false, ["theme-catppuccin-latte"]);
  await act(() => hook.result.current.setTheme("claude"));
  assertTheme("claude", "#1F1E1D", true, ["dark", "theme-claude"]);
  await act(() => hook.result.current.setTheme("daylight"));
  assertTheme("daylight", "#FFFFFF", false, ["theme-daylight"]);
  await act(() => hook.result.current.setTheme("system"));
  assertTheme("dark", "#231F1B", true, ["dark", "theme-dark"], "system");
  await changeOS(false);
  assertTheme("light", "#F2F0EA", false, ["theme-light"], "system");
  await act(() => hook.result.current.setTheme("omp"));
  await changeOS(true);
  assertTheme("omp", "#0A0A0C", true, ["omp"]);

  await act(() => hook.result.current.setTheme("system"));
  assertTheme("dark", "#231F1B", true, ["dark", "theme-dark"], "system");
  hook.unmount();
  await changeOS(false);
  assert.equal(root.getAttribute("data-theme"), "dark", "unmounted consumers no longer update browser chrome");
  assert.equal(meta.getAttribute("content"), "#231F1B");
  hook = renderHook(() => useTheme());
  assertTheme("light", "#F2F0EA", false, ["theme-light"], "system");
});
