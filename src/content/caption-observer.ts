/**
 * Multi-Platform Live Caption Observer & Closed Shadow DOM Floating Pill (`src/content/caption-observer.ts`).
 *
 * - Runs ONLY on Google Meet, Microsoft Teams Web, and Zoom Web (scoped via manifest.json).
 * - Batches DOM inspections with `requestAnimationFrame` + throttle so meeting video/audio never janks.
 * - Mounts a Closed Shadow DOM minimizable pill (`● Live`, speaker count, ⭐ Highlight, ✅ Action,
 *   Pause/Resume, Open Panel) with ZERO CSS leakage into host meeting apps and ZERO `innerHTML`.
 */
import { clearChildren, el } from "../shared/dom-safe.js";
import { detectDefaultLanguage, t } from "../shared/i18n.js";
import {
  extractMeetingRoute,
  loadLanguagePreference,
  sendRuntimeMessage,
  subscribeLanguagePreference,
} from "../shared/platform.js";
import type {
  ActiveSessionState,
  ExtractedCaption,
  MeetingPlatform,
  RuntimeMessage,
  UiLanguage,
} from "../shared/types.js";
import {
  detectMeetingPlatform,
  extractCaptionsFromDocument,
  extractMeetingTitle,
} from "./platform-adapters.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
const win = window as unknown as Record<string, any>;

function resolveEffectivePlatform(): MeetingPlatform | null {
  const detected = detectMeetingPlatform(window.location.href);
  if (detected) return detected;

  // Local loopback test fixture hook (only active on 127.0.0.1 / localhost during E2E tests)
  if (window.location.hostname === "127.0.0.1" || window.location.hostname === "localhost") {
    const sim = document.documentElement?.getAttribute("data-mutejot-sim-platform");
    if (sim === "google-meet" || sim === "microsoft-teams" || sim === "zoom-web") {
      return sim;
    }
  }
  return null;
}

const PILL_CSS = `
:host {
  all: initial;
  position: fixed;
  right: 18px;
  bottom: 84px;
  z-index: 2147483640;
  font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  color: #f8fafc;
}
.pill {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 11px;
  border-radius: 999px;
  background: rgba(11, 18, 34, 0.92);
  border: 1px solid rgba(52, 211, 153, 0.35);
  box-shadow: 0 10px 28px rgba(2, 6, 23, 0.42);
  backdrop-filter: blur(8px);
  color: #f8fafc;
  font-size: 12px;
  line-height: 1.2;
  user-select: none;
}
.pill.collapsed {
  padding: 6px 10px;
  gap: 6px;
}
.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #10b981;
  box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.25);
  flex-shrink: 0;
}
.dot.paused {
  background: #f59e0b;
  box-shadow: 0 0 0 3px rgba(245, 158, 11, 0.22);
}
.dot.cc-off {
  background: #94a3b8;
  box-shadow: none;
}
.status {
  font-weight: 600;
  white-space: nowrap;
}
.meta {
  color: #94a3b8;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.nudge {
  color: #fcd34d;
  font-weight: 600;
  white-space: nowrap;
}
.sep {
  width: 1px;
  height: 16px;
  background: rgba(148, 163, 184, 0.28);
}
button {
  all: unset;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 4px 8px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.08);
  color: #f8fafc;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.14s ease;
}
button:hover {
  background: rgba(20, 184, 166, 0.28);
}
button:focus-visible {
  outline: 2px solid #2dd4bf;
  outline-offset: 2px;
}
button.icon-btn {
  padding: 4px 6px;
}
.toast {
  color: #34d399;
  font-weight: 600;
  font-size: 11px;
  white-space: nowrap;
}
[hidden] {
  display: none !important;
}
@media (prefers-reduced-motion: reduce) {
  button {
    transition: none;
  }
}
`;

function isHtmlMeetingDocument(doc: Document | undefined): boolean {
  if (!doc || !doc.documentElement) return false;
  const ct = typeof doc.contentType === "string" ? doc.contentType.toLowerCase() : "";
  if (ct && ct !== "text/html" && ct !== "application/xhtml+xml") {
    return false;
  }
  if (typeof HTMLElement !== "undefined" && !(doc.documentElement instanceof HTMLElement)) {
    return false;
  }
  return Boolean(doc.body);
}

function initCaptionObserver(): void {
  if (win.__mutejotObserverInstalled) return;
  if (!isHtmlMeetingDocument(document)) return;

  const platform = resolveEffectivePlatform();
  if (!platform) return;

  win.__mutejotObserverInstalled = true;

  let lang: UiLanguage = detectDefaultLanguage();
  let paused = false;
  let collapsed = false;
  let captionsDetected = false;
  let utteranceCount = 0;
  let speakerCount = 0;
  let flashMessage = "";
  let flashTimer: ReturnType<typeof setTimeout> | null = null;
  let lastPayloadFingerprint = "";
  let lastSentAt = 0;
  let currentRoute = extractMeetingRoute(window.location.href);
  let routeSeq = 0;
  let rafId: number | null = null;
  let throttleTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingScan = false;
  let isTogglingPause = false;
  let disposed = false;
  const SCAN_THROTTLE_MS = 180;

  const runtimeApi = (globalThis as any).browser?.runtime ?? (globalThis as any).chrome?.runtime;
  const hadRuntimeId = Boolean(runtimeApi?.id);

  // Load persisted UI language preference & react to live language toggles (never touch host localStorage)
  void loadLanguagePreference(lang, false).then((savedLang) => {
    if (disposed) return;
    if (savedLang !== lang) {
      lang = savedLang;
      renderPill();
    }
  });
  const unsubscribeLang = subscribeLanguagePreference((nextLang) => {
    if (disposed) return;
    if (nextLang !== lang) {
      lang = nextLang;
      renderPill();
    }
  }, false);

  // Mount Closed Shadow DOM pill (zero host CSS leakage!)
  const host = document.createElement("div");
  host.id = "mutejot-hud-host";
  const shadow = host.attachShadow({ mode: "closed" });
  const styleNode = document.createElement("style");
  styleNode.textContent = PILL_CSS;
  const pillContainer = document.createElement("div");
  shadow.appendChild(styleNode);
  shadow.appendChild(pillContainer);

  let bodyObserved = false;

  function ensureBodyObserver(): void {
    if (!bodyObserved && document.body && !disposed) {
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
      });
      bodyObserved = true;
    }
  }

  function mountHost(): void {
    if (!host.isConnected && document.body) {
      document.body.appendChild(host);
    }
    ensureBodyObserver();
  }

  function showFlash(msg: string): void {
    if (disposed) return;
    flashMessage = msg;
    renderPill();
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      flashTimer = null;
      if (disposed) return;
      flashMessage = "";
      renderPill();
    }, 2200);
  }

  // Persistent Closed Shadow DOM nodes so live caption updates NEVER destroy buttons mid-click or steal keyboard focus!
  interface PillRefs {
    mode: "expanded" | "collapsed";
    lang: UiLanguage;
    dot: HTMLElement;
    status: HTMLElement;
    meta?: HTMLElement;
    toast?: HTMLElement;
    pauseBtn?: HTMLButtonElement;
  }
  let pillRefs: PillRefs | null = null;

  function updatePillInPlace(refs: PillRefs): void {
    const dotClass = paused ? "dot paused" : captionsDetected ? "dot" : "dot cc-off";
    refs.dot.className = dotClass;

    if (refs.mode === "collapsed") {
      refs.status.textContent = t(lang, "hudBrandCollapsed");
      return;
    }

    const statusLabel = paused
      ? t(lang, "hudPaused")
      : captionsDetected
        ? t(lang, "hudLive")
        : t(lang, "hudTurnOnCc");

    refs.status.className = captionsDetected || paused ? "status" : "nudge";
    refs.status.textContent = statusLabel;
    if (refs.meta) {
      refs.meta.textContent = `${speakerCount} ${t(lang, "speakersUnit")} · ${utteranceCount} ${t(lang, "utterancesUnit")}`;
    }
    if (refs.toast) {
      refs.toast.textContent = flashMessage;
      refs.toast.hidden = !flashMessage;
    }
    if (refs.pauseBtn) {
      refs.pauseBtn.textContent = paused ? `▶ ${t(lang, "resume")}` : `⏸ ${t(lang, "pause")}`;
      refs.pauseBtn.setAttribute("aria-pressed", String(paused));
    }
  }

  function renderPill(): void {
    const desiredMode: "expanded" | "collapsed" = collapsed ? "collapsed" : "expanded";
    if (pillRefs && pillRefs.mode === desiredMode && pillRefs.lang === lang) {
      updatePillInPlace(pillRefs);
      return;
    }

    clearChildren(pillContainer);

    if (collapsed) {
      const dot = el("span", { className: "dot", aria: { hidden: true } });
      const status = el("span", { className: "status", text: t(lang, "hudBrandCollapsed") });
      const mini = el(
        "div",
        { className: "pill collapsed" },
        dot,
        status,
        el("button", {
          type: "button",
          className: "icon-btn",
          text: "+",
          title: t(lang, "hudExpand"),
          aria: { label: t(lang, "hudExpand") },
          on: {
            click: () => {
              collapsed = false;
              renderPill();
            },
          },
        }),
      );
      pillContainer.appendChild(mini);
      pillRefs = { mode: "collapsed", lang, dot, status };
      updatePillInPlace(pillRefs);
      return;
    }

    const dot = el("span", { className: "dot", aria: { hidden: true } });
    const status = el("span", { className: "status" });
    const meta = el("span", { className: "meta" });
    const toast = el("span", { className: "toast", role: "status", aria: { live: "polite" }, hidden: true });
    const pauseBtn = el("button", {
      type: "button",
      aria: { pressed: paused },
      on: {
        click: async () => {
          if (isTogglingPause || disposed) return;
          isTogglingPause = true;
          try {
            const res = await sendSafeMessage({
              type: "MUTEJOT_TOGGLE_CAPTURE",
              action: paused ? "resume" : "pause",
            });
            if (disposed) return;
            if (res?.state) {
              syncFromState(res.state);
            } else if (res?.ok) {
              paused = !paused;
              renderPill();
            }
          } finally {
            isTogglingPause = false;
          }
        },
      },
    });

    const pill = el(
      "div",
      { className: "pill", role: "region", aria: { label: t(lang, "ariaHudControls") } },
      dot,
      status,
      meta,
      toast,
      el("span", { className: "sep", aria: { hidden: true } }),
      el("button", {
        type: "button",
        text: `⭐ ${t(lang, "quickHighlight")}`,
        on: {
          click: async () => {
            const res = await sendSafeMessage({ type: "MUTEJOT_QUICK_TAG", tag: "highlight" });
            if (!disposed && res) showFlash(res.ok ? "⭐" : t(lang, "noActiveLineToast"));
          },
        },
      }),
      el("button", {
        type: "button",
        text: `✅ ${t(lang, "quickAction")}`,
        on: {
          click: async () => {
            const res = await sendSafeMessage({ type: "MUTEJOT_QUICK_TAG", tag: "action" });
            if (!disposed && res) showFlash(res.ok ? "✅" : t(lang, "noActiveLineToast"));
          },
        },
      }),
      pauseBtn,
      el("button", {
        type: "button",
        text: `▤ ${t(lang, "openHub")}`,
        on: {
          click: () => {
            void sendSafeMessage({ type: "MUTEJOT_OPEN_HUB" });
          },
        },
      }),
      el("button", {
        type: "button",
        className: "icon-btn",
        text: "−",
        title: t(lang, "hudMinimize"),
        aria: { label: t(lang, "hudMinimize") },
        on: {
          click: () => {
            collapsed = true;
            renderPill();
          },
        },
      }),
    );

    pillContainer.appendChild(pill);
    pillRefs = { mode: "expanded", lang, dot, status, meta, toast, pauseBtn };
    updatePillInPlace(pillRefs);
  }

  function syncFromState(state: ActiveSessionState): void {
    if (state.status === "idle") {
      paused = false;
      utteranceCount = 0;
      speakerCount = 0;
      captionsDetected = false;
    } else {
      paused = state.status === "paused";
      utteranceCount = state.utteranceCount;
      speakerCount = state.speakerCount;
      captionsDetected = state.captionsDetected || state.utteranceCount > 0;
    }
    host.hidden = !state.hudVisible;
    renderPill();
  }

  function computeFingerprint(captions: readonly ExtractedCaption[]): string {
    return captions.map((c) => `${c.nodeKey}|${c.speaker}|${c.text}`).join("\n");
  }

  async function sendSafeMessage(msg: RuntimeMessage) {
    if (disposed) return null;
    if (hadRuntimeId && !runtimeApi?.id) {
      teardown();
      return null;
    }
    const res = await sendRuntimeMessage(msg);
    if (res.error && /extension context invalidated/i.test(res.error)) {
      teardown();
      return null;
    }
    return res;
  }

  function handleRouteTransitionIfNeeded(): boolean {
    if (disposed) return false;
    const nextRoute = extractMeetingRoute(window.location.href);
    if (!nextRoute || nextRoute === currentRoute) return false;
    currentRoute = nextRoute;
    const reqRouteSeq = ++routeSeq;
    lastPayloadFingerprint = "";
    lastSentAt = 0;
    captionsDetected = false;
    utteranceCount = 0;
    speakerCount = 0;
    paused = false;
    renderPill();
    void sendSafeMessage({
      type: "MUTEJOT_SESSION_HELLO",
      platform: platform!,
      title: extractMeetingTitle(platform!, document),
      url: window.location.href,
    }).then((res) => {
      if (!disposed && reqRouteSeq === routeSeq && res?.state) {
        syncFromState(res.state);
      }
    });
    return true;
  }

  function scanAndSend(forceStatus = false): void {
    if (disposed) return;
    handleRouteTransitionIfNeeded();
    if (disposed || paused) return;
    const reqRouteSeq = routeSeq;
    const extraction = extractCaptionsFromDocument(platform!, document);
    const prevDetected = captionsDetected;
    captionsDetected = extraction.containerFound || extraction.captions.length > 0;

    if (captionsDetected !== prevDetected) {
      renderPill();
      void sendSafeMessage({
        type: "MUTEJOT_CAPTION_STATUS",
        platform: platform!,
        containerFound: captionsDetected,
      });
    }

    if (extraction.captions.length === 0) {
      if (forceStatus) {
        void sendSafeMessage({
          type: "MUTEJOT_CAPTION_STATUS",
          platform: platform!,
          containerFound: extraction.containerFound,
        });
      }
      return;
    }

    const fp = computeFingerprint(extraction.captions);
    const now = Date.now();
    if (fp === lastPayloadFingerprint && now - lastSentAt < 4000) {
      return;
    }
    lastPayloadFingerprint = fp;
    lastSentAt = now;

    void sendSafeMessage({
      type: "MUTEJOT_CAPTION_EVENT",
      platform: platform!,
      title: extractMeetingTitle(platform!, document),
      url: window.location.href,
      captions: extraction.captions,
      containerFound: extraction.containerFound,
      timestampMs: now,
    }).then((res) => {
      if (!disposed && reqRouteSeq === routeSeq && res?.state) {
        syncFromState(res.state);
      }
    });
  }

  function scheduleScan(): void {
    if (disposed || paused) return;
    if (throttleTimer !== null) {
      pendingScan = true;
      return;
    }
    if (rafId !== null) return;
    rafId = window.requestAnimationFrame(() => {
      rafId = null;
      if (disposed) return;
      scanAndSend(false);
      if (disposed) return;
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        if (!disposed && pendingScan) {
          pendingScan = false;
          scheduleScan();
        }
      }, SCAN_THROTTLE_MS);
    });
  }

  // Register background command listener
  const onRuntimeMessage = (
    msg: RuntimeMessage,
    _sender?: unknown,
    sendResponse?: (res: { ok: boolean }) => void,
  ) => {
    if (disposed) return;
    if (msg?.type === "MUTEJOT_HUD_COMMAND") {
      if (
        msg.command === "sync" &&
        msg.state &&
        (!msg.state.meetingRoute || msg.state.meetingRoute === currentRoute)
      ) {
        syncFromState(msg.state);
      } else if (msg.command === "flash" && msg.flashText) {
        showFlash(msg.flashText);
      }
      try {
        sendResponse?.({ ok: true });
      } catch {
        // ignore closed message channel
      }
    }
  };
  runtimeApi?.onMessage?.addListener?.(onRuntimeMessage);

  // Observe caption DOM mutations without blocking the meeting main thread
  const observer = new MutationObserver((mutations) => {
    if (disposed) return;
    // Ignore mutations originating from our own host
    for (const m of mutations) {
      if (m.target === host || host.contains(m.target)) continue;
      scheduleScan();
      break;
    }
  });

  // Mount HUD and announce session to background
  mountHost();
  renderPill();

  const initialRouteSeq = routeSeq;
  void sendSafeMessage({
    type: "MUTEJOT_SESSION_HELLO",
    platform,
    title: extractMeetingTitle(platform, document),
    url: window.location.href,
  }).then((res) => {
    if (!disposed && initialRouteSeq === routeSeq && res?.state) {
      syncFromState(res.state);
    }
  });

  // On Zoom Web (`app.zoom.us/wc/*`), captions render inside same-origin `iframe#webclient`
  let iframeObserver: MutationObserver | null = null;
  let observedIframeEl: HTMLIFrameElement | null = null;
  let observedIframeBody: HTMLElement | null = null;
  const onZoomIframeLoad = () => {
    if (!disposed) syncZoomIframeObserver();
  };

  function syncZoomIframeObserver(): void {
    if (disposed || platform !== "zoom-web") return;
    try {
      const iframe = document.querySelector("#webclient") as HTMLIFrameElement | null;
      if (iframe !== observedIframeEl) {
        observedIframeEl?.removeEventListener("load", onZoomIframeLoad);
        observedIframeEl = iframe;
        observedIframeEl?.addEventListener("load", onZoomIframeLoad);
      }
      const body = iframe?.contentDocument?.body ?? null;
      if (body && body !== observedIframeBody) {
        iframeObserver?.disconnect();
        observedIframeBody = body;
        iframeObserver = new MutationObserver(() => {
          if (!disposed) scheduleScan();
        });
        iframeObserver.observe(body, {
          childList: true,
          subtree: true,
          characterData: true,
        });
        scheduleScan();
      } else if (!body && observedIframeBody) {
        iframeObserver?.disconnect();
        iframeObserver = null;
        observedIframeBody = null;
      }
    } catch {
      // Cross-origin iframe — ignore safely
    }
  }

  ensureBodyObserver();
  syncZoomIframeObserver();

  const onRouteEvent = () => {
    if (handleRouteTransitionIfNeeded()) {
      scheduleScan();
    }
  };
  window.addEventListener("popstate", onRouteEvent);
  window.addEventListener("hashchange", onRouteEvent);

  // Gentle periodic check for CC status, SPA route changes & late-mounted caption regions/iframes
  const pollTimer = window.setInterval(() => {
    if (disposed) return;
    if (hadRuntimeId && !runtimeApi?.id) {
      teardown();
      return;
    }
    mountHost();
    syncZoomIframeObserver();
    scanAndSend(false);
  }, 2500);

  function teardown(): void {
    if (disposed) return;
    disposed = true;
    observer.disconnect();
    iframeObserver?.disconnect();
    iframeObserver = null;
    observedIframeEl?.removeEventListener("load", onZoomIframeLoad);
    observedIframeEl = null;
    observedIframeBody = null;
    window.clearInterval(pollTimer);
    window.removeEventListener("popstate", onRouteEvent);
    window.removeEventListener("hashchange", onRouteEvent);
    window.removeEventListener("pagehide", teardown);
    try {
      runtimeApi?.onMessage?.removeListener?.(onRuntimeMessage);
    } catch {
      // ignore invalidated runtime
    }
    unsubscribeLang();
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (throttleTimer) {
      clearTimeout(throttleTimer);
      throttleTimer = null;
    }
    if (flashTimer) {
      clearTimeout(flashTimer);
      flashTimer = null;
    }
    host.remove();
    win.__mutejotObserverInstalled = false;
  }

  // Initial scan in case captions were already active before content script ran
  scanAndSend(true);

  // Clean up observer, timers, listeners, and rAF on page unload
  window.addEventListener("pagehide", teardown, { once: true });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initCaptionObserver, { once: true });
} else {
  initCaptionObserver();
}
