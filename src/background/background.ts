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
import { CaptionMerger } from "../core/caption-merger.js";
import { sanitizeMeetingUrl } from "../shared/dom-safe.js";
import { detectDefaultLanguage } from "../shared/i18n.js";
import {
  createId,
  type ActiveSessionState,
  type MeetingPlatform,
  type MeetingRecord,
  type RuntimeMessage,
  type RuntimeResponse,
  type UtteranceTag,
} from "../shared/types.js";
import {
  getMeeting,
  listUtterancesByMeeting,
  putMeeting,
  putMeetingAndUtterance,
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

async function loadActiveState(): Promise<ActiveSessionState> {
  try {
    const res = await ext?.storage?.local?.get?.(SESSION_STATE_KEY);
    const saved = res?.[SESSION_STATE_KEY];
    if (saved && typeof saved === "object") {
      return { ...createIdleState(), ...saved };
    }
  } catch {
    // ignore
  }
  return createIdleState();
}

async function saveActiveState(state: ActiveSessionState): Promise<void> {
  try {
    await ext?.storage?.local?.set?.({ [SESSION_STATE_KEY]: state });
  } catch {
    // ignore
  }
  await updateActionBadge(state);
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

function broadcastUpdate(reason: "caption" | "state" | "tag" | "delete" | "summary", meetingId?: string): void {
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
): Promise<CaptionMerger> {
  if (activeMerger && activeMerger.meetingId === meetingId) {
    return activeMerger;
  }
  const existingUtterances = await listUtterancesByMeeting(meetingId);
  activeMerger = new CaptionMerger({
    meetingId,
    startedAt,
    initialUtterances: existingUtterances,
  });
  return activeMerger;
}

async function ensureLiveMeeting(
  tabId: number | null,
  platform: MeetingPlatform,
  title: string,
  rawUrl: string,
  state: ActiveSessionState,
): Promise<{ state: ActiveSessionState; meeting: MeetingRecord; merger: CaptionMerger }> {
  const sanitizedUrl = sanitizeMeetingUrl(rawUrl);

  // Reuse active meeting if same tab & not ended
  if (state.meetingId && (state.tabId === tabId || state.tabId === null) && state.status !== "idle") {
    const existing = await getMeeting(state.meetingId);
    if (existing) {
      const merger = await ensureMergerForMeeting(existing.id, existing.startedAt);
      if (title && title !== existing.title && existing.title.endsWith("Call")) {
        existing.title = title;
        await putMeeting(existing);
      }
      return { state, meeting: existing, merger };
    }
  }

  const now = Date.now();
  const meetingId = createId("mtg");
  const meeting: MeetingRecord = {
    id: meetingId,
    title: title || "Live Meeting",
    platform,
    url: sanitizedUrl,
    startedAt: now,
    endedAt: null,
    language: detectDefaultLanguage(),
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
  const state = await loadActiveState();
  // If same tab already active, keep it; otherwise prepare live session
  if (state.meetingId && state.tabId === senderTabId && state.status !== "idle") {
    return { ok: true, state };
  }

  const nextState: ActiveSessionState = {
    tabId: senderTabId,
    meetingId: null,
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
  const current = await loadActiveState();
  if (current.status === "paused") {
    return { ok: true, state: current };
  }

  const { state, meeting, merger } = await ensureLiveMeeting(
    senderTabId,
    msg.platform,
    msg.title,
    msg.url,
    current,
  );

  let mutated = false;
  for (const cap of msg.captions) {
    const merged = merger.ingest({
      speaker: cap.speaker,
      text: cap.text,
      timestampMs: msg.timestampMs,
      nodeKey: cap.nodeKey,
    });
    if (merged.action !== "ignored" && merged.utterance) {
      mutated = true;
      meeting.participants = merger.getParticipants();
      meeting.utteranceCount = merger.getUtterances().length;
      meeting.wordCount = merger.getTotalWordCount();
      meeting.status = "live";
      await putMeetingAndUtterance(meeting, merged.utterance);
    }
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
}

async function handleToggleCapture(
  action: "toggle" | "pause" | "resume" | "stop",
): Promise<RuntimeResponse> {
  const state = await loadActiveState();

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

async function handleQuickTag(tag: Exclude<UtteranceTag, "none">): Promise<RuntimeResponse> {
  const state = await loadActiveState();
  if (!state.meetingId) {
    return { ok: false, error: "No active meeting to tag", state };
  }
  const meeting = await getMeeting(state.meetingId);
  if (!meeting) {
    return { ok: false, error: "Active meeting not found", state };
  }
  const merger = await ensureMergerForMeeting(meeting.id, meeting.startedAt);
  const tagged = merger.tagLatest(tag);
  if (!tagged) {
    return { ok: false, error: "No caption lines captured yet", state };
  }
  await putUtterance(tagged);
  await syncHudTab(state.tabId, state, tag === "highlight" ? "⭐" : "✅");
  broadcastUpdate("tag", meeting.id);
  return { ok: true, data: tagged, state };
}

async function handleAddManualUtterance(
  msg: Extract<RuntimeMessage, { type: "MUTEJOT_ADD_MANUAL_UTTERANCE" }>,
): Promise<RuntimeResponse> {
  const state = await loadActiveState();
  let targetId = msg.meetingId || state.meetingId;
  let meeting = targetId ? await getMeeting(targetId) : null;

  if (!meeting) {
    const now = Date.now();
    targetId = createId("mtg");
    meeting = {
      id: targetId,
      title: "Quick Meeting Notes",
      platform: "manual",
      url: "",
      startedAt: now,
      endedAt: null,
      language: detectDefaultLanguage(),
      participants: [],
      utteranceCount: 0,
      wordCount: 0,
      tags: [],
      status: "ended",
    };
    await putMeeting(meeting);
  }

  const merger = await ensureMergerForMeeting(meeting.id, meeting.startedAt);
  const added = merger.appendManual(msg.speaker || "You", msg.text, msg.tag || "none", Date.now());
  if (!added) {
    return { ok: false, error: "Empty note text" };
  }

  meeting.participants = merger.getParticipants();
  meeting.utteranceCount = merger.getUtterances().length;
  meeting.wordCount = merger.getTotalWordCount();
  await putMeetingAndUtterance(meeting, added);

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
  (message: RuntimeMessage, sender: { tab?: { id?: number } }, sendResponse: (res: RuntimeResponse) => void) => {
    const senderTabId = typeof sender?.tab?.id === "number" ? sender.tab.id : null;

    void (async () => {
      try {
        if (!message || typeof message.type !== "string") {
          sendResponse({ ok: false, error: "Invalid message" });
          return;
        }
        switch (message.type) {
          case "MUTEJOT_SESSION_HELLO": {
            const res = await serializeTask(() => handleSessionHello(message, senderTabId));
            sendResponse(res);
            return;
          }
          case "MUTEJOT_CAPTION_EVENT": {
            const res = await serializeTask(() => handleCaptionEvent(message, senderTabId));
            sendResponse(res);
            return;
          }
          case "MUTEJOT_CAPTION_STATUS": {
            const res = await serializeTask(async () => {
              const st = await loadActiveState();
              if (st.tabId === senderTabId || st.tabId === null) {
                const next = { ...st, captionsDetected: message.containerFound };
                await saveActiveState(next);
                broadcastUpdate("state", next.meetingId ?? undefined);
                return { ok: true, state: next };
              }
              return { ok: true, state: st };
            });
            sendResponse(res);
            return;
          }
          case "MUTEJOT_GET_ACTIVE_STATE": {
            const state = await loadActiveState();
            sendResponse({ ok: true, state });
            return;
          }
          case "MUTEJOT_TOGGLE_CAPTURE": {
            const res = await serializeTask(() => handleToggleCapture(message.action));
            sendResponse(res);
            return;
          }
          case "MUTEJOT_QUICK_TAG": {
            const res = await serializeTask(() => handleQuickTag(message.tag));
            sendResponse(res);
            return;
          }
          case "MUTEJOT_ADD_MANUAL_UTTERANCE": {
            const res = await serializeTask(() => handleAddManualUtterance(message));
            sendResponse(res);
            return;
          }
          case "MUTEJOT_OPEN_HUB": {
            const st = await loadActiveState();
            await openHubPage(message.meetingId || st.meetingId || undefined);
            sendResponse({ ok: true });
            return;
          }
          case "MUTEJOT_OPEN_SIDEBAR": {
            await openHubPage();
            sendResponse({ ok: true });
            return;
          }
          default:
            sendResponse({ ok: true });
        }
      } catch (err) {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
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
    void serializeTask(() => handleToggleCapture("toggle"));
  } else if (command === "quick-highlight") {
    void serializeTask(() => handleQuickTag("highlight"));
  }
});

// ============================================================================
// Tab Close Cleanup
// ============================================================================
ext?.tabs?.onRemoved?.addListener?.((closedTabId: number) => {
  void serializeTask(async () => {
    const state = await loadActiveState();
    if (state.tabId === closedTabId) {
      await handleToggleCapture("stop");
    }
  });
});

// Clear stale live badge on install/startup if no active tab exists
ext?.runtime?.onStartup?.addListener?.(() => {
  void serializeTask(async () => {
    const idle = createIdleState();
    await saveActiveState(idle);
  });
});
