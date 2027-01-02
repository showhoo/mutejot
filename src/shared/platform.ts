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
  try {
    if (typeof b?.sidebarAction?.open === "function") {
      return { invoked: true, promise: Promise.resolve(b.sidebarAction.open()) };
    }
    if (typeof c?.sidebarAction?.open === "function") {
      return { invoked: true, promise: Promise.resolve(c.sidebarAction.open()) };
    }
    if (typeof c?.sidePanel?.open === "function" && typeof windowId === "number") {
      return { invoked: true, promise: Promise.resolve(c.sidePanel.open({ windowId })) };
    }
  } catch {
    return { invoked: false };
  }
  return { invoked: false };
}

/**
 * Normalizes a user-entered BYOK Base URL before HTML5 validation or saving:
 * - Trims leading/trailing whitespace and trailing slashes.
 * - Auto-prepends `http://` for bare `127.0.0.1` / `localhost` addresses.
 * - Auto-prepends `https://` for bare domain hosts (e.g. `api.openai.com/v1`).
 * - Leaves explicit schemes intact so insecure remote `http://` or `javascript:` URLs
 *   continue to be strictly rejected by `extractOriginPattern()`.
 */
function stripTrailingPathSlashes(urlStr: string): string {
  const qIdx = urlStr.search(/[?#]/);
  if (qIdx === -1) return urlStr.replace(/\/+$/, "");
  return `${urlStr.slice(0, qIdx).replace(/\/+$/, "")}${urlStr.slice(qIdx)}`;
}

export function normalizeByokBaseUrl(raw: string): string {
  if (!raw || typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";

  if (/^(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(trimmed)) {
    return stripTrailingPathSlashes(`http://${trimmed}`);
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    return stripTrailingPathSlashes(trimmed);
  }
  // Preserve non-HTTP schemes (e.g. javascript:, data:, file:) so extractOriginPattern rejects them
  if (/^[a-z][a-z0-9+.-]*:(?!\d+(?:\/|$))/i.test(trimmed)) {
    return trimmed;
  }
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:\/|$)/i.test(trimmed)) {
    return stripTrailingPathSlashes(`https://${trimmed}`);
  }
  return trimmed;
}

/**
 * Extracts a safe MV3 host origin permission pattern (`https://host/*` or `http://127.0.0.1/*` / `http://localhost/*`)
 * from a user-configured BYOK endpoint URL. Rejects insecure non-localhost `http://` URLs,
 * embedded credentials, and non-MV3-compatible hosts (e.g. IPv6 literals or leading/trailing dots).
 */
export function extractOriginPattern(endpointUrl: string): string | null {
  if (!endpointUrl || typeof endpointUrl !== "string") return null;
  let parsed: URL;
  try {
    parsed = new URL(endpointUrl.trim());
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host.includes("..") ||
    host.startsWith(".") ||
    host.endsWith(".") ||
    host.includes("[") ||
    host.includes("]") ||
    host.includes(":")
  ) {
    return null;
  }
  if (parsed.protocol === "https:") {
    return `https://${host}/*`;
  }
  if (parsed.protocol === "http:" && (host === "127.0.0.1" || host === "localhost")) {
    return `http://${host}/*`;
  }
  return null;
}

/**
 * Extracts a normalized meeting route key (`origin + pathname`, without volatile query/hash)
 * for detecting SPA meeting transitions inside the same browser tab.
 */
export function extractMeetingRoute(rawUrl: string): string {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return `${parsed.origin.toLowerCase()}${pathname}`;
  } catch {
    return "";
  }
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
    return Promise.resolve(api.request({ origins: [originPattern] })).then(
      (granted) => Boolean(granted),
      () => false,
    );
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
    if (res === undefined || res === null) {
      return { ok: false, error: "No response from extension background" };
    }
    return res as RuntimeResponse<T>;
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
  try {
    await tabsApi.create({ url });
  } catch {
    // ignore closed window / restricted context errors
  }
}

/**
 * Downloads a Blob purely via `<a download>` + Blob URL — requires ZERO `downloads` permission!
 */
export function downloadBlobViaAnchor(blob: Blob, filename: string): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  const parent = document.body ?? document.documentElement;
  if (!parent) return;
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = blobUrl;
  a.download = filename;
  a.rel = "noopener";
  a.hidden = true;
  parent.appendChild(a);
  try {
    a.click();
  } finally {
    a.remove();
    setTimeout(() => {
      try {
        URL.revokeObjectURL(blobUrl);
      } catch {
        // ignore
      }
    }, 60_000);
  }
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

export function subscribeThemePreference(onChange: (theme: ThemePreference) => void): () => void {
  const storageApi = g.browser?.storage ?? g.chrome?.storage;
  const onStorageChanged = (changes: Record<string, { newValue?: unknown }>, areaName?: string) => {
    if ((!areaName || areaName === "local") && changes?.[THEME_STORAGE_KEY]) {
      onChange(normalizeThemePreference(changes[THEME_STORAGE_KEY]?.newValue));
    }
  };
  storageApi?.onChanged?.addListener?.(onStorageChanged);

  const onWindowStorage = (ev: StorageEvent) => {
    if (ev.key === THEME_STORAGE_KEY) {
      onChange(normalizeThemePreference(ev.newValue));
    }
  };
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("storage", onWindowStorage);
  }

  return () => {
    try {
      storageApi?.onChanged?.removeListener?.(onStorageChanged);
    } catch {
      // ignore
    }
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("storage", onWindowStorage);
    }
  };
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

export async function loadLanguagePreference(
  fallback: UiLanguage,
  useLocalStorage = true,
): Promise<UiLanguage> {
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
  if (useLocalStorage) {
    try {
      if (typeof localStorage !== "undefined") {
        const v = localStorage.getItem(LANG_STORAGE_KEY);
        if (v === "en" || v === "zh-CN") return v;
      }
    } catch {
      // ignore
    }
  }
  return fallback;
}

export function applyDocumentLanguage(
  lang: UiLanguage,
  pageTitle?: string,
  doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
): void {
  if (!doc?.documentElement) return;
  doc.documentElement.lang = lang;
  if (pageTitle) {
    doc.title = pageTitle;
  }
}

export function subscribeLanguagePreference(
  onChange: (lang: UiLanguage) => void,
  useLocalStorage = true,
): () => void {
  const storageApi = g.browser?.storage ?? g.chrome?.storage;
  const onStorageChanged = (changes: Record<string, { newValue?: unknown }>, areaName?: string) => {
    const nv = changes?.[LANG_STORAGE_KEY]?.newValue;
    if ((!areaName || areaName === "local") && (nv === "en" || nv === "zh-CN")) {
      onChange(nv);
    }
  };
  storageApi?.onChanged?.addListener?.(onStorageChanged);

  const onWindowStorage = (ev: StorageEvent) => {
    if (ev.key === LANG_STORAGE_KEY && (ev.newValue === "en" || ev.newValue === "zh-CN")) {
      onChange(ev.newValue);
    }
  };
  if (useLocalStorage && typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("storage", onWindowStorage);
  }

  return () => {
    try {
      storageApi?.onChanged?.removeListener?.(onStorageChanged);
    } catch {
      // ignore
    }
    if (useLocalStorage && typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("storage", onWindowStorage);
    }
  };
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
// Modern Web Guidance: Native <dialog> Close Reset (`returnValue = ''`) & Light-Dismiss Fallback
// ============================================================================
export interface DialogBehaviorOptions {
  lightDismiss?: boolean;
  onClose?: (returnValue: string) => void;
}

export function attachDialogBehavior(
  dialog: HTMLDialogElement,
  options: DialogBehaviorOptions = {},
): void {
  dialog.addEventListener("close", () => {
    const chosen = dialog.returnValue || "";
    dialog.returnValue = "";
    options.onClose?.(chosen);
  });

  if (options.lightDismiss && typeof HTMLDialogElement !== "undefined" && !("closedBy" in HTMLDialogElement.prototype)) {
    const isOutside = (ev: PointerEvent): boolean => {
      const rect = dialog.getBoundingClientRect();
      return (
        ev.clientX < rect.left ||
        ev.clientX > rect.right ||
        ev.clientY < rect.top ||
        ev.clientY > rect.bottom
      );
    };
    let pressedOutside = false;
    dialog.addEventListener("pointerdown", (ev) => {
      pressedOutside = isOutside(ev);
    });
    dialog.addEventListener("pointerup", (ev) => {
      if (pressedOutside && isOutside(ev)) {
        dialog.close("");
      }
      pressedOutside = false;
    });
  }
}

// ============================================================================
// Modern Web Guidance: Sync `aria-invalid`, `aria-describedby` & Polite Live Announcer with `:user-invalid`
// ============================================================================
function linkFieldError(el: HTMLElement, shown: boolean): void {
  const errorId = el.dataset.error;
  if (!errorId) return;
  const ids = (el.getAttribute("aria-describedby") || "")
    .split(/\s+/)
    .filter((id) => id && id !== errorId);
  if (shown) ids.push(errorId);
  if (ids.length) el.setAttribute("aria-describedby", ids.join(" "));
  else el.removeAttribute("aria-describedby");
}

export function resetFormValidationState(form: HTMLFormElement): void {
  for (const ctrl of Array.from(form.elements)) {
    if (
      ctrl instanceof HTMLInputElement ||
      ctrl instanceof HTMLSelectElement ||
      ctrl instanceof HTMLTextAreaElement
    ) {
      ctrl.setCustomValidity("");
      ctrl.setAttribute("aria-invalid", "false");
      linkFieldError(ctrl, false);
    }
  }
}

export function syncFieldValidationState(
  ctrl: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
): boolean {
  const isInvalid = !ctrl.validity.valid;
  ctrl.setAttribute("aria-invalid", isInvalid ? "true" : "false");
  linkFieldError(ctrl, isInvalid);
  return !isInvalid;
}

export function focusFirstInvalidField(form: HTMLFormElement): HTMLElement | null {
  for (const ctrl of Array.from(form.elements)) {
    if (
      ctrl instanceof HTMLInputElement ||
      ctrl instanceof HTMLSelectElement ||
      ctrl instanceof HTMLTextAreaElement
    ) {
      if (!ctrl.validity.valid) {
        ctrl.setAttribute("aria-invalid", "true");
        linkFieldError(ctrl, true);
        ctrl.focus();
        return ctrl;
      }
    }
  }
  return null;
}

export function bindAccessibleValidation(root: ParentNode = document): void {
  // One polite screen-reader live region per document for post-blur/change error announcements
  let announcer: HTMLDivElement | null = null;
  if (typeof document !== "undefined" && document.body) {
    announcer = document.getElementById("mutejot-a11y-announcer") as HTMLDivElement | null;
    if (!announcer) {
      announcer = document.createElement("div");
      announcer.id = "mutejot-a11y-announcer";
      announcer.setAttribute("aria-live", "polite");
      announcer.className = "visually-hidden";
      document.body.appendChild(announcer);
    }
  }

  let announceTimer: ReturnType<typeof setTimeout> | null = null;
  let announcedField: HTMLElement | null = null;
  const announced = new WeakSet<HTMLElement>();

  const announceError = (el: HTMLElement) => {
    if (!announcer || !el.dataset.error) return;
    const errNode = document.getElementById(el.dataset.error);
    if (!errNode) return;
    const msg = (errNode.textContent || "").replace(/\s+/g, " ").trim();
    if (!msg) return;
    if (announceTimer) clearTimeout(announceTimer);
    announcer.textContent = "";
    announcedField = el;
    announceTimer = setTimeout(() => {
      if (announcer) announcer.textContent = msg;
    }, 400);
  };

  const syncAria = (target: EventTarget | null, fromInvalidEvent = false, shouldAnnounce = false) => {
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
    if (isInvalid) {
      if (shouldAnnounce && !announced.has(target)) {
        announceError(target);
        announced.add(target);
      }
      target.setAttribute("aria-invalid", "true");
      linkFieldError(target, true);
    } else {
      target.setAttribute("aria-invalid", "false");
      linkFieldError(target, false);
      announced.delete(target);
      if (announcedField === target && announcer) {
        if (announceTimer) clearTimeout(announceTimer);
        announcer.textContent = "";
      }
    }
  };

  root.querySelectorAll("input, select, textarea").forEach((ctrl) => {
    if (!ctrl.hasAttribute("aria-invalid")) {
      ctrl.setAttribute("aria-invalid", "false");
    }
  });

  root.addEventListener("blur", (ev) => syncAria(ev.target, false, true), true);
  root.addEventListener("change", (ev) => syncAria(ev.target, false, true), true);
  root.addEventListener("input", (ev) => {
    if (ev.target instanceof HTMLElement && ev.target.hasAttribute("aria-invalid")) {
      syncAria(ev.target, false, false);
    }
  });
  root.addEventListener(
    "invalid",
    (ev) => {
      if (ev.target instanceof HTMLElement) announced.add(ev.target);
      syncAria(ev.target, true, false);
    },
    true,
  );
  root.addEventListener(
    "reset",
    (ev) => {
      if (ev.target instanceof HTMLFormElement) {
        const form = ev.target;
        setTimeout(() => {
          Array.from(form.elements).forEach((el) => syncAria(el, false, false));
        }, 0);
      }
    },
    true,
  );
}
