/**
 * MV3 Background Coordinator (`src/background/background.ts`).
 *
 * Compatible with Firefox 140+ MV3 Event Page (`background.scripts`) and
 * Chromium 120+ MV3 Service Worker (`background.service_worker`).
 *
 * - Ephemeral-safe: persists `ActiveSessionState` in `storage.local` and rehydrates
 *   `CaptionMerger` from IndexedDB `mutejot_db` after worker sleep/wake.
 * - Coordinates live caption ingestion, toolbar badge (`LIVE` / count / `PAUS`),
 *   keyboard shortcuts (`Alt+Shift+M` toggle capture, `Alt+Shift+H` quick highlight),
 *   and live updates to open Popup / Sidebar / Hub views.
 */
import { detectMeetingPlatform } from "../content/platform-adapters.js";
import { CaptionMerger, normalizeCaptionText } from "../core/caption-merger.js";
import { sanitizeMeetingUrl } from "../shared/dom-safe.js";
import { detectDefaultLanguage } from "../shared/i18n.js";
import { extractMeetingRoute, loadLanguagePreference } from "../shared/platform.js";
import {
  createId,
  type ActiveSessionState,
  type MeetingPlatform,
  type MeetingRecord,
  type RuntimeMessage,
  type RuntimeResponse,
  type UtteranceRecord,
  type UtteranceTag,
} from "../shared/types.js";
import {
  getMeeting,
  isQuotaExceededError,
  listUtterancesByMeeting,
  putMeeting,
  putMeetingAndUtterance,
  putMeetingAndUtterances,
  putUtterance,
} from "../storage/meeting-db.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
const g = globalThis as Record<string, any>;
const ext = g.browser ?? g.chrome;

const SESSION_STATE_KEY = "mutejot_active_session_v1";

function createIdleState(): ActiveSessionState {
  return {
    tabId: null,
    meetingId: null,
    meetingRoute: "",
    platform: null,
    title: "",
    status: "idle",
    captionsDetected: false,
    utteranceCount: 0,
    speakerCount: 0,
    startedAt: null,
    hudVisible: true,
  };
}

let activeMerger: CaptionMerger | null = null;
let writeChain: Promise<unknown> = Promise.resolve();

function serializeTask<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeChain.then(fn, fn);
  writeChain = next.catch(() => undefined);
  return next;
}

function runSerializedTask(fn: () => Promise<unknown>): void {
  void serializeTask(fn).catch(() => undefined);
}

async function loadActiveState(): Promise<ActiveSessionState> {
  // Prefer MV3 storage.session exclusively when supported (survives SW/Event Page sleep,
  // auto-clears cleanly on browser restart without resurrecting stale tabIds from storage.local).
  const sessionArea = ext?.storage?.session;
  if (sessionArea?.get) {
    try {
      const res = await sessionArea.get(SESSION_STATE_KEY);
      const saved = res?.[SESSION_STATE_KEY];
      return saved && typeof saved === "object"
        ? { ...createIdleState(), ...saved }
        : createIdleState();
    } catch {
      // Fall back to storage.local only if storage.session is unavailable/rejected
    }
  }
  const localArea = ext?.storage?.local;
  if (localArea?.get) {
    try {
      const res = await localArea.get(SESSION_STATE_KEY);
      const saved = res?.[SESSION_STATE_KEY];
      if (saved && typeof saved === "object") {
        return { ...createIdleState(), ...saved };
      }
    } catch {
      // ignore
    }
  }
  return createIdleState();
}

async function saveActiveState(state: ActiveSessionState): Promise<void> {
  let savedToSession = false;
  const sessionArea = ext?.storage?.session;
  if (sessionArea?.set) {
    try {
      await sessionArea.set({ [SESSION_STATE_KEY]: state });
      savedToSession = true;
    } catch {
      // fall through to storage.local
    }
  }
  if (!savedToSession && ext?.storage?.local?.set) {
    try {
      await ext.storage.local.set({ [SESSION_STATE_KEY]: state });
    } catch {
      // ignore
    }
  }
  await updateActionBadge(state);
}

async function finalizeMeetingIfPresent(meetingId: string | null): Promise<void> {
  if (!meetingId) return;
  try {
    const existing = await getMeeting(meetingId);
    if (existing && existing.status !== "ended") {
      existing.status = "ended";
      existing.endedAt = Date.now();
      await putMeeting(existing);
    }
  } catch {
    // ignore
  }
}

async function verifyActiveTabAlive(state: ActiveSessionState): Promise<ActiveSessionState> {
  if (state.status === "idle" || typeof state.tabId !== "number" || !ext?.tabs?.get) {
    return state;
  }
  try {
    const tab = await ext.tabs.get(state.tabId);
    if (tab && typeof tab.url === "string" && tab.url && !detectMeetingPlatform(tab.url)) {
      await finalizeMeetingIfPresent(state.meetingId);
      activeMerger = null;
      const idle = createIdleState();
      await saveActiveState(idle);
      return idle;
    }
    return state;
  } catch {
    // Tracked meeting tab no longer exists (e.g., closed while worker was sleeping)
    await finalizeMeetingIfPresent(state.meetingId);
    activeMerger = null;
    const idle = createIdleState();
    await saveActiveState(idle);
    return idle;
  }
}

async function updateActionBadge(state: ActiveSessionState): Promise<void> {
  const actionApi = ext?.action;
  if (!actionApi?.setBadgeText) return;
  try {
    if (state.status === "live") {
      const label = state.utteranceCount > 0 ? String(Math.min(999, state.utteranceCount)) : "LIVE";
      await actionApi.setBadgeText({ text: label });
      await actionApi.setBadgeBackgroundColor?.({ color: "#059669" });
    } else if (state.status === "paused") {
      await actionApi.setBadgeText({ text: "PAUS" });
      await actionApi.setBadgeBackgroundColor?.({ color: "#d97706" });
    } else {
      await actionApi.setBadgeText({ text: "" });
    }
  } catch {
    // ignore
  }
}

function broadcastUpdate(reason: "caption" | "state" | "tag" | "delete" | "summary" | "edit", meetingId?: string): void {
  try {
    const p = ext?.runtime?.sendMessage?.({
      type: "MUTEJOT_BROADCAST_UPDATE",
      reason,
      meetingId,
    } satisfies RuntimeMessage);
    if (p && typeof p.catch === "function") {
      p.catch(() => undefined);
    }
  } catch {
    // ignore when no UI pages are open
  }
}

async function syncHudTab(tabId: number | null, state: ActiveSessionState, flashText?: string): Promise<void> {
  if (typeof tabId !== "number" || !ext?.tabs?.sendMessage) return;
  try {
    await ext.tabs.sendMessage(tabId, {
      type: "MUTEJOT_HUD_COMMAND",
      command: flashText ? "flash" : "sync",
      state,
      flashText,
    } satisfies RuntimeMessage);
  } catch {
    // tab may have closed or reloaded
  }
}

async function ensureMergerForMeeting(
  meetingId: string,
  startedAt: number,
  cacheAsActive = true,
): Promise<CaptionMerger> {
  if (activeMerger && activeMerger.meetingId === meetingId) {
    return activeMerger;
  }
  const existingUtterances = await listUtterancesByMeeting(meetingId);
  const merger = new CaptionMerger({
    meetingId,
    startedAt,
    initialUtterances: existingUtterances,
  });
  if (cacheAsActive) {
    activeMerger = merger;
  }
  return merger;
}

async function ensureLiveMeeting(
  tabId: number | null,
  platform: MeetingPlatform,
  title: string,
  rawUrl: string,
  state: ActiveSessionState,
): Promise<{ state: ActiveSessionState; meeting: MeetingRecord; merger: CaptionMerger }> {
  const sanitizedUrl = sanitizeMeetingUrl(rawUrl);
  const incomingRoute = extractMeetingRoute(sanitizedUrl);

  // Reuse active meeting ONLY if same tab, not ended, AND same meeting URL route (handles SPA room changes!)
  if (state.meetingId && (state.tabId === tabId || state.tabId === null) && state.status !== "idle") {
    const existing = await getMeeting(state.meetingId);
    if (existing && existing.status !== "ended") {
      const existingRoute = state.meetingRoute || extractMeetingRoute(existing.url);
      const isDifferentRoom =
        Boolean(incomingRoute && existingRoute) && incomingRoute !== existingRoute;

      if (!isDifferentRoom) {
        const merger = await ensureMergerForMeeting(existing.id, existing.startedAt);
        const isGenericFallbackTitle =
          existing.title === "Google Meet Call" ||
          existing.title === "Microsoft Teams Call" ||
          existing.title === "Zoom Meeting";
        if (title && title !== existing.title && isGenericFallbackTitle) {
          existing.title = title;
          await putMeeting(existing);
        }
        return { state, meeting: existing, merger };
      }

      // User joined a new meeting room in the same tab (SPA route change): finalize previous meeting cleanly!
      await finalizeMeetingIfPresent(existing.id);
      activeMerger = null;
    }
  } else if (state.meetingId && state.tabId !== null && tabId !== null && state.tabId !== tabId) {
    // Switching live capture to a different tab: finalize the previous tab's meeting cleanly first!
    await finalizeMeetingIfPresent(state.meetingId);
    activeMerger = null;
  }

  const now = Date.now();
  const meetingId = createId("mtg");
  const prefLang = await loadLanguagePreference(detectDefaultLanguage());
  const meeting: MeetingRecord = {
    id: meetingId,
    title: title || (prefLang === "zh-CN" ? "实时会议" : "Live Meeting"),
    platform,
    url: sanitizedUrl,
    startedAt: now,
    endedAt: null,
    language: prefLang,
    participants: [],
    utteranceCount: 0,
    wordCount: 0,
    tags: [],
    status: "live",
  };
  await putMeeting(meeting);

  const merger = new CaptionMerger({ meetingId, startedAt: now });
  activeMerger = merger;

  const nextState: ActiveSessionState = {
    tabId,
    meetingId,
    meetingRoute: incomingRoute,
    platform,
    title: meeting.title,
    status: "live",
    captionsDetected: state.captionsDetected,
    utteranceCount: 0,
    speakerCount: 0,
    startedAt: now,
    hudVisible: true,
  };
  await saveActiveState(nextState);
  return { state: nextState, meeting, merger };
}

async function handleSessionHello(
  msg: Extract<RuntimeMessage, { type: "MUTEJOT_SESSION_HELLO" }>,
  senderTabId: number | null,
): Promise<RuntimeResponse> {
  const state = await verifyActiveTabAlive(await loadActiveState());
  const incomingRoute = extractMeetingRoute(sanitizeMeetingUrl(msg.url));
  const sameRoute =
    !incomingRoute || !state.meetingRoute || incomingRoute === state.meetingRoute;

  // If same tab and same meeting route is already active, keep it
  if (state.meetingId && state.tabId === senderTabId && state.status !== "idle" && sameRoute) {
    return { ok: true, state };
  }

  // Do NOT let an idle secondary meeting tab clobber an active recording in another live tab,
  // and do NOT leak the other tab's session state into the secondary tab's HUD!
  if (
    state.status !== "idle" &&
    state.meetingId &&
    state.tabId !== null &&
    senderTabId !== null &&
    state.tabId !== senderTabId
  ) {
    return { ok: true };
  }

  // If same tab navigated to a new meeting room (SPA transition), finalize old meeting first
  if (state.meetingId && state.tabId === senderTabId && !sameRoute) {
    await finalizeMeetingIfPresent(state.meetingId);
    activeMerger = null;
  }

  const nextState: ActiveSessionState = {
    tabId: senderTabId,
    meetingId: null,
    meetingRoute: incomingRoute,
    platform: msg.platform,
    title: msg.title,
    status: "live",
    captionsDetected: false,
    utteranceCount: 0,
    speakerCount: 0,
    startedAt: null,
    hudVisible: true,
  };
  await saveActiveState(nextState);
  broadcastUpdate("state");
  return { ok: true, state: nextState };
}

async function handleCaptionEvent(
  msg: Extract<RuntimeMessage, { type: "MUTEJOT_CAPTION_EVENT" }>,
  senderTabId: number | null,
): Promise<RuntimeResponse> {
  let current = await loadActiveState();

  // Protect an active recording in another live tab from cross-tab ping-pong fragmentation & HUD bleed!
  if (
    current.status !== "idle" &&
    current.meetingId &&
    current.tabId !== null &&
    senderTabId !== null &&
    current.tabId !== senderTabId
  ) {
    current = await verifyActiveTabAlive(current);
    if (
      current.status !== "idle" &&
      current.meetingId &&
      current.tabId !== null &&
      current.tabId !== senderTabId
    ) {
      return { ok: true };
    }
  }

  if (current.status === "paused") {
    const isOwnerTab =
      senderTabId === null || current.tabId === null || current.tabId === senderTabId;
    return isOwnerTab ? { ok: true, state: current } : { ok: true };
  }

  try {
    const { state, meeting, merger } = await ensureLiveMeeting(
      senderTabId,
      msg.platform,
      msg.title,
      msg.url,
      current,
    );

    const changedById = new Map<string, UtteranceRecord>();
    for (const cap of msg.captions) {
      const merged = merger.ingest({
        speaker: cap.speaker,
        text: cap.text,
        timestampMs: msg.timestampMs,
        nodeKey: cap.nodeKey,
      });
      if (merged.action !== "ignored" && merged.utterance) {
        changedById.set(merged.utterance.id, merged.utterance);
      }
    }

    const mutated = changedById.size > 0;
    if (mutated) {
      meeting.participants = merger.getParticipants();
      meeting.utteranceCount = merger.getUtteranceCount();
      meeting.wordCount = merger.getTotalWordCount();
      meeting.status = "live";
      await putMeetingAndUtterances(meeting, Array.from(changedById.values()));
    }

    const nextState: ActiveSessionState = {
      ...state,
      tabId: senderTabId ?? state.tabId,
      title: meeting.title,
      captionsDetected: msg.containerFound || msg.captions.length > 0,
      utteranceCount: meeting.utteranceCount,
      speakerCount: meeting.participants.length,
    };
    await saveActiveState(nextState);

    if (mutated) {
      broadcastUpdate("caption", meeting.id);
    }
    return { ok: true, state: nextState };
  } catch (err) {
    // Discard in-memory merger so unpersisted captions never diverge from IndexedDB
    activeMerger = null;
    if (isQuotaExceededError(err)) {
      return { ok: false, error: "Local browser storage quota exceeded", state: current };
    }
    throw err;
  }
}

async function handleToggleCapture(
  action: "toggle" | "pause" | "resume" | "stop",
  senderTabId: number | null = null,
): Promise<RuntimeResponse> {
  const state = await loadActiveState();

  // Content script in a non-owning secondary tab must not pause/stop another tab's active recording
  if (
    senderTabId !== null &&
    state.tabId !== null &&
    state.tabId !== senderTabId &&
    state.status !== "idle"
  ) {
    return { ok: false, error: "Another tab owns the active session" };
  }

  if (action === "stop") {
    if (state.meetingId) {
      const m = await getMeeting(state.meetingId);
      if (m) {
        m.status = "ended";
        m.endedAt = Date.now();
        await putMeeting(m);
      }
    }
    activeMerger = null;
    const idle = createIdleState();
    await saveActiveState(idle);
    await syncHudTab(state.tabId, idle);
    broadcastUpdate("state", state.meetingId ?? undefined);
    return { ok: true, state: idle };
  }

  if (state.status === "idle") {
    return { ok: false, error: "No active meeting session", state };
  }

  const nextStatus: "live" | "paused" =
    action === "pause"
      ? "paused"
      : action === "resume"
        ? "live"
        : state.status === "paused"
          ? "live"
          : "paused";

  const nextState: ActiveSessionState = { ...state, status: nextStatus };
  if (nextState.meetingId) {
    const m = await getMeeting(nextState.meetingId);
    if (m) {
      m.status = nextStatus;
      await putMeeting(m);
    }
  }
  await saveActiveState(nextState);
  await syncHudTab(nextState.tabId, nextState);
  broadcastUpdate("state", nextState.meetingId ?? undefined);
  return { ok: true, state: nextState };
}

async function handleQuickTag(
  tag: Exclude<UtteranceTag, "none">,
  senderTabId: number | null = null,
): Promise<RuntimeResponse> {
  const state = await loadActiveState();
  if (
    senderTabId !== null &&
    state.tabId !== null &&
    state.tabId !== senderTabId &&
    state.status !== "idle"
  ) {
    return { ok: false, error: "Another tab owns the active session" };
  }
  if (!state.meetingId) {
    return { ok: false, error: "No active meeting to tag", state };
  }
  const meeting = await getMeeting(state.meetingId);
  if (!meeting) {
    return { ok: false, error: "Active meeting not found", state };
  }
  const isLiveMeeting = state.meetingId === meeting.id;
  const merger = await ensureMergerForMeeting(meeting.id, meeting.startedAt, isLiveMeeting);
  const tagged = merger.tagLatest(tag);
  if (!tagged) {
    return { ok: false, error: "No caption lines captured yet", state };
  }
  try {
    await putUtterance(tagged);
  } catch (err) {
    if (activeMerger === merger) activeMerger = null;
    throw err;
  }
  await syncHudTab(state.tabId, state, tag === "highlight" ? "⭐" : "✅");
  broadcastUpdate("tag", meeting.id);
  return { ok: true, data: tagged, state };
}

async function handleAddManualUtterance(
  msg: Extract<RuntimeMessage, { type: "MUTEJOT_ADD_MANUAL_UTTERANCE" }>,
): Promise<RuntimeResponse> {
  if (!normalizeCaptionText(msg.text)) {
    return { ok: false, error: "Empty note text" };
  }
  const state = await loadActiveState();
  let targetId = msg.meetingId || state.meetingId;
  let meeting = targetId ? await getMeeting(targetId) : null;

  if (!meeting) {
    const now = Date.now();
    targetId = createId("mtg");
    const prefLang = msg.lang ?? (await loadLanguagePreference(detectDefaultLanguage()));
    meeting = {
      id: targetId,
      title: prefLang === "zh-CN" ? "快速会议笔记" : "Quick Meeting Notes",
      platform: "manual",
      url: "",
      startedAt: now,
      endedAt: null,
      language: prefLang,
      participants: [],
      utteranceCount: 0,
      wordCount: 0,
      tags: [],
      status: "ended",
    };
    await putMeeting(meeting);
  }

  const isLiveMeeting = state.meetingId === meeting.id;
  const merger = await ensureMergerForMeeting(meeting.id, meeting.startedAt, isLiveMeeting);
  let relativeSecOverride: number | undefined;
  if (!isLiveMeeting && meeting.status === "ended") {
    const existing = merger.getUtterances();
    const lastSec = existing.reduce(
      (m, u) => (Number.isFinite(u.relativeSec) ? Math.max(m, u.relativeSec) : m),
      0,
    );
    relativeSecOverride = existing.length === 0 ? 0 : lastSec + 10;
  }
  const added = merger.appendManual(
    msg.speaker || "You",
    msg.text,
    msg.tag || "none",
    Date.now(),
    relativeSecOverride,
  );
  if (!added) {
    return { ok: false, error: "Empty note text" };
  }

  meeting.participants = merger.getParticipants();
  meeting.utteranceCount = merger.getUtteranceCount();
  meeting.wordCount = merger.getTotalWordCount();
  try {
    await putMeetingAndUtterance(meeting, added);
  } catch (err) {
    if (activeMerger === merger) activeMerger = null;
    throw err;
  }

  if (state.meetingId === meeting.id) {
    const nextState: ActiveSessionState = {
      ...state,
      utteranceCount: meeting.utteranceCount,
      speakerCount: meeting.participants.length,
    };
    await saveActiveState(nextState);
    await syncHudTab(nextState.tabId, nextState);
  }

  broadcastUpdate("caption", meeting.id);
  return { ok: true, data: added };
}

async function openHubPage(meetingId?: string): Promise<void> {
  const suffix = meetingId ? `?meeting=${encodeURIComponent(meetingId)}` : "";
  const url = ext?.runtime?.getURL?.(`hub.html${suffix}`);
  if (url && ext?.tabs?.create) {
    await ext.tabs.create({ url });
  }
}

// ============================================================================
// Runtime Message Router
// ============================================================================
ext?.runtime?.onMessage?.addListener?.(
  (
    message: RuntimeMessage,
    sender: { tab?: { id?: number; url?: string }; url?: string },
    sendResponse: (res: RuntimeResponse) => void,
  ) => {
    const senderTabId = typeof sender?.tab?.id === "number" ? sender.tab.id : null;
    const extRootUrl = typeof ext?.runtime?.getURL === "function" ? String(ext.runtime.getURL("")) : "";
    const senderUrl =
      typeof sender?.url === "string"
        ? sender.url
        : typeof sender?.tab?.url === "string"
          ? sender.tab.url
          : "";
    const isExtensionPageSender =
      senderTabId === null ||
      (Boolean(extRootUrl) && senderUrl.startsWith(extRootUrl)) ||
      /^(?:moz|chrome)-extension:\/\//i.test(senderUrl);
    const controlSenderTabId = isExtensionPageSender ? null : senderTabId;
    const safeSendResponse = (res: RuntimeResponse): void => {
      try {
        sendResponse(res);
      } catch {
        // Message channel closed before async handler finished (e.g. tab navigated/closed)
      }
    };

    void (async () => {
      try {
        if (!message || typeof message.type !== "string") {
          safeSendResponse({ ok: false, error: "Invalid message" });
          return;
        }
        switch (message.type) {
          case "MUTEJOT_SESSION_HELLO": {
            const res = await serializeTask(() => handleSessionHello(message, senderTabId));
            safeSendResponse(res);
            return;
          }
          case "MUTEJOT_CAPTION_EVENT": {
            const res = await serializeTask(() => handleCaptionEvent(message, senderTabId));
            safeSendResponse(res);
            return;
          }
          case "MUTEJOT_CAPTION_STATUS": {
            const res = await serializeTask(async () => {
              const st = await loadActiveState();
              if (st.status !== "idle" && (st.tabId === senderTabId || st.tabId === null)) {
                const next = { ...st, captionsDetected: message.containerFound };
                await saveActiveState(next);
                broadcastUpdate("state", next.meetingId ?? undefined);
                return { ok: true, state: next };
              }
              return { ok: true };
            });
            safeSendResponse(res);
            return;
          }
          case "MUTEJOT_GET_ACTIVE_STATE": {
            const state = await serializeTask(async () => {
              const raw = await loadActiveState();
              return verifyActiveTabAlive(raw);
            });
            safeSendResponse({ ok: true, state });
            return;
          }
          case "MUTEJOT_MEETING_DELETED": {
            const res = await serializeTask(async () => {
              const state = await loadActiveState();
              if (activeMerger?.meetingId === message.meetingId) {
                activeMerger = null;
              }
              if (state.meetingId === message.meetingId) {
                const idle = createIdleState();
                await saveActiveState(idle);
                await syncHudTab(state.tabId, idle);
                broadcastUpdate("delete", message.meetingId);
                return { ok: true, state: idle };
              }
              broadcastUpdate("delete", message.meetingId);
              return { ok: true, state };
            });
            safeSendResponse(res);
            return;
          }
          case "MUTEJOT_NOTIFY_UPDATE": {
            const res = await serializeTask(async () => {
              // Keep in-memory activeMerger & active session counters in sync when Hub/Sidebar edits a live meeting
              if (message.meetingId) {
                if (activeMerger && activeMerger.meetingId === message.meetingId) {
                  if (message.reason === "tag" && message.utteranceId && message.tag) {
                    activeMerger.tagUtterance(message.utteranceId, message.tag);
                  } else if (
                    message.reason === "caption" ||
                    message.reason === "edit" ||
                    message.reason === "delete"
                  ) {
                    // Force rehydrate on next live caption so edits/deletions stay consistent with IndexedDB
                    activeMerger = null;
                  }
                }
                const state = await loadActiveState();
                if (
                  state.meetingId === message.meetingId &&
                  (message.reason === "caption" ||
                    message.reason === "edit" ||
                    message.reason === "delete" ||
                    message.reason === "state")
                ) {
                  const fresh = await getMeeting(message.meetingId).catch(() => null);
                  if (fresh) {
                    const nextState: ActiveSessionState = {
                      ...state,
                      title: fresh.title,
                      utteranceCount: fresh.utteranceCount,
                      speakerCount: fresh.participants.length,
                    };
                    await saveActiveState(nextState);
                    await syncHudTab(nextState.tabId, nextState);
                  }
                }
              }
              broadcastUpdate(message.reason, message.meetingId);
              return { ok: true };
            });
            safeSendResponse(res);
            return;
          }
          case "MUTEJOT_TOGGLE_CAPTURE": {
            const res = await serializeTask(() => handleToggleCapture(message.action, controlSenderTabId));
            safeSendResponse(res);
            return;
          }
          case "MUTEJOT_QUICK_TAG": {
            const res = await serializeTask(() => handleQuickTag(message.tag, controlSenderTabId));
            safeSendResponse(res);
            return;
          }
          case "MUTEJOT_ADD_MANUAL_UTTERANCE": {
            const res = await serializeTask(() => handleAddManualUtterance(message));
            safeSendResponse(res);
            return;
          }
          case "MUTEJOT_OPEN_HUB": {
            const st = await loadActiveState();
            await openHubPage(message.meetingId || st.meetingId || undefined);
            safeSendResponse({ ok: true });
            return;
          }
          case "MUTEJOT_OPEN_SIDEBAR": {
            await openHubPage();
            safeSendResponse({ ok: true });
            return;
          }
          default:
            safeSendResponse({ ok: true });
        }
      } catch (err) {
        safeSendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();

    return true; // keep async message channel open
  },
);

// ============================================================================
// Keyboard Shortcuts (`Alt+Shift+M` & `Alt+Shift+H`)
// ============================================================================
ext?.commands?.onCommand?.addListener?.((command: string) => {
  if (command === "toggle-capture") {
    runSerializedTask(() => handleToggleCapture("toggle"));
  } else if (command === "quick-highlight") {
    runSerializedTask(() => handleQuickTag("highlight"));
  }
});

// ============================================================================
// Tab Close & Navigation Cleanup
// ============================================================================
ext?.tabs?.onRemoved?.addListener?.((closedTabId: number) => {
  runSerializedTask(async () => {
    const state = await loadActiveState();
    if (state.tabId === closedTabId) {
      await handleToggleCapture("stop");
    }
  });
});

ext?.tabs?.onUpdated?.addListener?.(
  (updatedTabId: number, changeInfo: { url?: string }) => {
    const nextUrl = changeInfo?.url;
    if (!nextUrl) return;
    runSerializedTask(async () => {
      const state = await loadActiveState();
      if (state.tabId !== updatedTabId || state.status === "idle") return;
      const nextPlatform = detectMeetingPlatform(nextUrl);
      if (!nextPlatform) {
        await handleToggleCapture("stop");
        return;
      }
      const nextRoute = extractMeetingRoute(sanitizeMeetingUrl(nextUrl));
      if (nextRoute && state.meetingRoute && nextRoute !== state.meetingRoute) {
        await finalizeMeetingIfPresent(state.meetingId);
        activeMerger = null;
        const resetState: ActiveSessionState = {
          ...createIdleState(),
          tabId: updatedTabId,
          platform: nextPlatform,
          meetingRoute: nextRoute,
          status: "live",
        };
        await saveActiveState(resetState);
        broadcastUpdate("state");
      }
    });
  },
);

// Clear stale live badge on install/startup if no active tab exists
ext?.runtime?.onStartup?.addListener?.(() => {
  runSerializedTask(async () => {
    const state = await loadActiveState();
    if (state.status === "idle") {
      await updateActionBadge(state);
    } else {
      await verifyActiveTabAlive(state);
    }
  });
});
