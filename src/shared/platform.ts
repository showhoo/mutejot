/**
 * Cross-Browser MV3 Platform Helpers, Synchronous User-Gesture Bridges,
 * 3-State Theme Manager, Local BYOK Storage & Accessible Validation Sync (`src/shared/platform.ts`).
 */
import { t } from "./i18n.js";
import type {
  ByokProvider,
  ByokSettings,
  RuntimeMessage,
  RuntimeResponse,
  ThemePreference,
  UiLanguage,
} from "./types.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
const g = globalThis as Record<string, any>;

export const ext: any = g.browser ?? g.chrome ?? null;

export function isFirefox(): boolean {
  return Boolean(g.browser?.sidebarAction || g.chrome?.sidebarAction);
}

export interface OpenSidebarSyncResult {
  invoked: boolean;
  promise?: Promise<void>;
}

/**
 * Returns true if the current browser exposes Firefox `sidebarAction.open`
 * or Chromium `sidePanel.open`. (Returns false on e.g. Firefox for Android.)
 */
export function supportsSidebarApi(): boolean {
  const b = g.browser;
  const c = g.chrome;
  return Boolean(
    typeof b?.sidebarAction?.open === "function" ||
      typeof c?.sidebarAction?.open === "function" ||
      typeof c?.sidePanel?.open === "function",
  );
}

export function requiresWindowIdForSidebar(): boolean {
  const b = g.browser;
  const c = g.chrome;
  if (
    typeof b?.sidebarAction?.open === "function" ||
    typeof c?.sidebarAction?.open === "function"
  ) {
    return false;
  }
  return typeof c?.sidePanel?.open === "function";
}

/**
 * Opens the browser sidebar / side panel SYNCHRONOUSLY inside a user click gesture.
 * IMPORTANT: Never place any `await` before calling this function!
 */
export function openSidebarSync(windowId?: number): OpenSidebarSyncResult {
  const b = g.browser;
  const c = g.chrome;
  if (typeof b?.sidebarAction?.open === "function") {
    return { invoked: true, promise: Promise.resolve(b.sidebarAction.open()) };
  }
  if (typeof c?.sidebarAction?.open === "function") {
    return { invoked: true, promise: Promise.resolve(c.sidebarAction.open()) };
  }
  if (typeof c?.sidePanel?.open === "function" && typeof windowId === "number") {
    return { invoked: true, promise: Promise.resolve(c.sidePanel.open({ windowId })) };
  }
  return { invoked: false };
}

/**
 * Extracts a safe MV3 host origin permission pattern (`https://host/*` or `http://127.0.0.1/*`)
 * from a user-configured BYOK endpoint URL. Rejects insecure non-localhost `http://` URLs.
 */
export function extractOriginPattern(endpointUrl: string): string | null {
  if (!endpointUrl || typeof endpointUrl !== "string") return null;
  let parsed: URL;
  try {
    parsed = new URL(endpointUrl.trim());
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol === "https:") {
    return `https://${host}/*`;
  }
  if (
    parsed.protocol === "http:" &&
    (host === "127.0.0.1" || host === "localhost" || host === "[::1]")
  ) {
    return `http://${host}/*`;
  }
  return null;
}

/**
 * Requests host permission for a single BYOK endpoint origin SYNCHRONOUSLY inside a click handler.
 * IMPORTANT: Never `await` before calling this function!
 */
export function requestOriginPermissionSync(originPattern: string): Promise<boolean> {
  const api = g.browser?.permissions ?? g.chrome?.permissions;
  if (!api?.request) {
    return Promise.resolve(true);
  }
  try {
    return Promise.resolve(api.request({ origins: [originPattern] })).then(Boolean);
  } catch {
    return Promise.resolve(false);
  }
}

export async function hasOriginPermission(originPattern: string): Promise<boolean> {
  const api = g.browser?.permissions ?? g.chrome?.permissions;
  if (!api?.contains) return true;
  try {
    return Boolean(await api.contains({ origins: [originPattern] }));
  } catch {
    return false;
  }
}

export async function sendRuntimeMessage<T = unknown>(
  message: RuntimeMessage,
): Promise<RuntimeResponse<T>> {
  const api = g.browser?.runtime ?? g.chrome?.runtime;
  if (!api?.sendMessage) {
    return { ok: false, error: "Extension runtime unavailable" };
  }
  try {
    const res = await api.sendMessage(message);
    return (res as RuntimeResponse<T>) ?? { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function openHubTab(meetingId?: string | null): Promise<void> {
  const runtimeApi = g.browser?.runtime ?? g.chrome?.runtime;
  const tabsApi = g.browser?.tabs ?? g.chrome?.tabs;
  if (!runtimeApi?.getURL || !tabsApi?.create) return;
  const suffix = meetingId ? `?meeting=${encodeURIComponent(meetingId)}` : "";
  const url = runtimeApi.getURL(`hub.html${suffix}`);
  await tabsApi.create({ url });
}

/**
 * Downloads a Blob purely via `<a download>` + Blob URL — requires ZERO `downloads` permission!
 */
export function downloadBlobViaAnchor(blob: Blob, filename: string): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = blobUrl;
  a.download = filename;
  a.rel = "noopener";
  a.hidden = true;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => {
    try {
      URL.revokeObjectURL(blobUrl);
    } catch {
      // ignore
    }
  }, 60_000);
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback below
  }
  return false;
}

// ============================================================================
// 3-State Theme Manager (Auto / Light / Dark) — Modern Web Guidance Compliant
// ============================================================================
const THEME_STORAGE_KEY = "mutejot_theme_v1";
const LANG_STORAGE_KEY = "mutejot_lang_v1";
const BYOK_STORAGE_KEY = "mutejot_byok_v1";

export function normalizeThemePreference(raw: unknown): ThemePreference {
  if (raw === "light" || raw === "dark" || raw === "auto") return raw;
  return "auto";
}

export function cycleThemePreference(current: ThemePreference): ThemePreference {
  if (current === "auto") return "light";
  if (current === "light") return "dark";
  return "auto";
}

export function applyThemeToDocument(
  theme: ThemePreference,
  doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
): void {
  if (!doc?.documentElement) return;
  const root = doc.documentElement;
  const meta = doc.querySelector('meta[name="color-scheme"]');
  if (theme === "light") {
    root.setAttribute("data-theme", "light");
    if (meta) meta.setAttribute("content", "light");
  } else if (theme === "dark") {
    root.setAttribute("data-theme", "dark");
    if (meta) meta.setAttribute("content", "dark");
  } else {
    root.removeAttribute("data-theme");
    if (meta) meta.setAttribute("content", "light dark");
  }
}

export async function loadThemePreference(): Promise<ThemePreference> {
  let cached: ThemePreference = "auto";
  try {
    if (typeof localStorage !== "undefined") {
      cached = normalizeThemePreference(localStorage.getItem(THEME_STORAGE_KEY));
    }
  } catch {
    // ignore
  }

  const localArea = g.browser?.storage?.local ?? g.chrome?.storage?.local;
  if (localArea?.get) {
    try {
      const res = await localArea.get(THEME_STORAGE_KEY);
      if (res && typeof res === "object" && THEME_STORAGE_KEY in res) {
        const stored = normalizeThemePreference(res[THEME_STORAGE_KEY]);
        try {
          if (typeof localStorage !== "undefined") {
            if (stored === "auto") localStorage.removeItem(THEME_STORAGE_KEY);
            else localStorage.setItem(THEME_STORAGE_KEY, stored);
          }
        } catch {
          // ignore
        }
        return stored;
      }
    } catch {
      // ignore
    }
  }
  return cached;
}

export async function saveThemePreference(theme: ThemePreference): Promise<void> {
  const safe = normalizeThemePreference(theme);
  try {
    if (typeof localStorage !== "undefined") {
      if (safe === "auto") localStorage.removeItem(THEME_STORAGE_KEY);
      else localStorage.setItem(THEME_STORAGE_KEY, safe);
    }
  } catch {
    // ignore
  }
  const localArea = g.browser?.storage?.local ?? g.chrome?.storage?.local;
  if (localArea?.set) {
    try {
      await localArea.set({ [THEME_STORAGE_KEY]: safe });
    } catch {
      // ignore
    }
  }
}

export function subscribeThemePreference(onChange: (theme: ThemePreference) => void): void {
  const storageApi = g.browser?.storage ?? g.chrome?.storage;
  storageApi?.onChanged?.addListener?.(
    (changes: Record<string, { newValue?: unknown }>, areaName?: string) => {
      if ((!areaName || areaName === "local") && changes?.[THEME_STORAGE_KEY]) {
        onChange(normalizeThemePreference(changes[THEME_STORAGE_KEY]?.newValue));
      }
    },
  );
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("storage", (ev: StorageEvent) => {
      if (ev.key === THEME_STORAGE_KEY) {
        onChange(normalizeThemePreference(ev.newValue));
      }
    });
  }
}

export function formatThemeButtonLabel(
  lang: UiLanguage,
  theme: ThemePreference,
  compact = false,
): { text: string; ariaLabel: string } {
  const icon = theme === "light" ? "☀" : theme === "dark" ? "☾" : "◐";
  const word =
    theme === "light"
      ? t(lang, "themeLight")
      : theme === "dark"
        ? t(lang, "themeDark")
        : t(lang, "themeAuto");
  const ariaLabel =
    lang === "zh-CN" ? `主题：${word}（点击切换）` : `Theme: ${word} (click to switch)`;
  return { text: compact ? icon : `${icon} ${word}`, ariaLabel };
}

export async function loadLanguagePreference(fallback: UiLanguage): Promise<UiLanguage> {
  const localArea = g.browser?.storage?.local ?? g.chrome?.storage?.local;
  if (localArea?.get) {
    try {
      const res = await localArea.get(LANG_STORAGE_KEY);
      if (res?.[LANG_STORAGE_KEY] === "en" || res?.[LANG_STORAGE_KEY] === "zh-CN") {
        return res[LANG_STORAGE_KEY];
      }
    } catch {
      // ignore
    }
  }
  try {
    if (typeof localStorage !== "undefined") {
      const v = localStorage.getItem(LANG_STORAGE_KEY);
      if (v === "en" || v === "zh-CN") return v;
    }
  } catch {
    // ignore
  }
  return fallback;
}

export async function saveLanguagePreference(lang: UiLanguage): Promise<void> {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(LANG_STORAGE_KEY, lang);
    }
  } catch {
    // ignore
  }
  const localArea = g.browser?.storage?.local ?? g.chrome?.storage?.local;
  if (localArea?.set) {
    try {
      await localArea.set({ [LANG_STORAGE_KEY]: lang });
    } catch {
      // ignore
    }
  }
}

// ============================================================================
// BYOK Settings (Strictly Local Only — browser.storage.local, NEVER exported)
// ============================================================================
export const DEFAULT_BYOK_ENDPOINTS: Record<ByokProvider, { baseUrl: string; model: string }> = {
  openai: { baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  anthropic: { baseUrl: "https://api.anthropic.com/v1", model: "claude-3-5-sonnet-latest" },
  gemini: { baseUrl: "https://generativelanguage.googleapis.com/v1beta", model: "gemini-2.5-flash" },
  ollama: { baseUrl: "http://127.0.0.1:11434", model: "llama3.2" },
};

export function createDefaultByokSettings(provider: ByokProvider = "openai"): ByokSettings {
  const preset = DEFAULT_BYOK_ENDPOINTS[provider];
  return {
    provider,
    baseUrl: preset.baseUrl,
    apiKey: "",
    model: preset.model,
    templateId: "executive",
  };
}

export async function loadByokSettings(): Promise<ByokSettings> {
  const defaults = createDefaultByokSettings("openai");
  const localArea = g.browser?.storage?.local ?? g.chrome?.storage?.local;
  if (localArea?.get) {
    try {
      const res = await localArea.get(BYOK_STORAGE_KEY);
      const saved = res?.[BYOK_STORAGE_KEY];
      if (saved && typeof saved === "object") {
        const provider: ByokProvider =
          saved.provider === "anthropic" ||
          saved.provider === "gemini" ||
          saved.provider === "ollama"
            ? saved.provider
            : "openai";
        const preset = DEFAULT_BYOK_ENDPOINTS[provider];
        return {
          provider,
          baseUrl: typeof saved.baseUrl === "string" && saved.baseUrl.trim() ? saved.baseUrl.trim() : preset.baseUrl,
          apiKey: typeof saved.apiKey === "string" ? saved.apiKey : "",
          model: typeof saved.model === "string" && saved.model.trim() ? saved.model.trim() : preset.model,
          templateId: saved.templateId || "executive",
          customPrompt: typeof saved.customPrompt === "string" ? saved.customPrompt : undefined,
        };
      }
    } catch {
      // ignore
    }
  }
  return defaults;
}

export async function saveByokSettings(settings: ByokSettings): Promise<void> {
  const localArea = g.browser?.storage?.local ?? g.chrome?.storage?.local;
  if (localArea?.set) {
    await localArea.set({ [BYOK_STORAGE_KEY]: settings });
  }
}

// ============================================================================
// Modern Web Guidance: Sync `aria-invalid` & `aria-describedby` with `:user-invalid`
// ============================================================================
export function bindAccessibleValidation(root: ParentNode = document): void {
  const linkError = (el: HTMLElement, shown: boolean) => {
    const errorId = el.dataset.error;
    if (!errorId) return;
    const ids = (el.getAttribute("aria-describedby") || "")
      .split(/\s+/)
      .filter((id) => id && id !== errorId);
    if (shown) ids.push(errorId);
    if (ids.length) el.setAttribute("aria-describedby", ids.join(" "));
    else el.removeAttribute("aria-describedby");
  };

  const syncAria = (target: EventTarget | null, fromInvalidEvent = false) => {
    if (!(target instanceof HTMLElement)) return;
    if (!target.matches("input, select, textarea")) return;
    let isInvalid = false;
    try {
      isInvalid = target.matches(":user-invalid");
    } catch {
      isInvalid = false;
    }
    if (
      fromInvalidEvent &&
      (target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement)
    ) {
      isInvalid = !target.validity.valid;
    }
    target.setAttribute("aria-invalid", isInvalid ? "true" : "false");
    linkError(target, isInvalid);
  };

  root.querySelectorAll("input, select, textarea").forEach((ctrl) => {
    if (!ctrl.hasAttribute("aria-invalid")) {
      ctrl.setAttribute("aria-invalid", "false");
    }
  });

  root.addEventListener("blur", (ev) => syncAria(ev.target), true);
  root.addEventListener("change", (ev) => syncAria(ev.target), true);
  root.addEventListener("input", (ev) => {
    if (ev.target instanceof HTMLElement && ev.target.hasAttribute("aria-invalid")) {
      syncAria(ev.target);
    }
  });
  root.addEventListener("invalid", (ev) => syncAria(ev.target, true), true);
  root.addEventListener(
    "reset",
    (ev) => {
      if (ev.target instanceof HTMLFormElement) {
        const form = ev.target;
        setTimeout(() => {
          Array.from(form.elements).forEach((el) => syncAria(el));
        }, 0);
      }
    },
    true,
  );
}
