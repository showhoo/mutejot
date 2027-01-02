/**
 * Core domain models & runtime messaging contracts for MuteJot (默记).
 */

export type MeetingPlatform =
  | "google-meet"
  | "microsoft-teams"
  | "zoom-web"
  | "manual"
  | "imported";

export type UtteranceTag = "none" | "highlight" | "action" | "decision" | "question";

export type UiLanguage = "en" | "zh-CN";

export type ThemePreference = "auto" | "light" | "dark";

export type SummaryProvider = "offline" | "openai" | "anthropic" | "gemini" | "ollama";

export type ByokProvider = Exclude<SummaryProvider, "offline">;

export type SummaryTemplateId =
  | "executive"
  | "actions"
  | "sales-discovery"
  | "eng-standup"
  | "bilingual"
  | "followup-email";

export interface MeetingRecord {
  id: string;
  title: string;
  platform: MeetingPlatform;
  url: string;
  startedAt: number;
  endedAt: number | null;
  language: UiLanguage;
  participants: string[];
  utteranceCount: number;
  wordCount: number;
  tags: string[];
  status: "live" | "paused" | "ended";
}

export interface UtteranceRecord {
  id: string;
  meetingId: string;
  speaker: string;
  text: string;
  timestampMs: number;
  updatedAtMs?: number;
  relativeSec: number;
  tag: UtteranceTag;
  pinned: boolean;
  nodeKey?: string;
}

export interface SummaryRecord {
  id: string;
  meetingId: string;
  provider: SummaryProvider;
  model?: string;
  templateId: SummaryTemplateId;
  markdown: string;
  createdAt: number;
}

export interface SpeakerStat {
  speaker: string;
  utteranceCount: number;
  wordCount: number;
  sharePercent: number;
  estimatedSeconds: number;
}

export interface MeetingBundle {
  meeting: MeetingRecord;
  utterances: UtteranceRecord[];
  summaries: SummaryRecord[];
}

export interface ByokSettings {
  provider: ByokProvider;
  baseUrl: string;
  /** Stored strictly in browser.storage.local; masked in UI; never exported or logged. */
  apiKey: string;
  model: string;
  templateId: SummaryTemplateId;
  customPrompt?: string;
}

export interface ActiveSessionState {
  tabId: number | null;
  meetingId: string | null;
  meetingRoute?: string;
  platform: MeetingPlatform | null;
  title: string;
  status: "idle" | "live" | "paused";
  captionsDetected: boolean;
  utteranceCount: number;
  speakerCount: number;
  startedAt: number | null;
  hudVisible: boolean;
}

export interface RawCaptionInput {
  speaker: string;
  text: string;
  timestampMs: number;
  nodeKey?: string;
}

export interface ExtractedCaption {
  speaker: string;
  text: string;
  nodeKey: string;
}

export interface CaptionExtractionResult {
  platform: MeetingPlatform;
  containerFound: boolean;
  captions: ExtractedCaption[];
}

export type RuntimeMessage =
  | {
      type: "MUTEJOT_SESSION_HELLO";
      platform: MeetingPlatform;
      title: string;
      url: string;
    }
  | {
      type: "MUTEJOT_CAPTION_EVENT";
      platform: MeetingPlatform;
      title: string;
      url: string;
      captions: ExtractedCaption[];
      containerFound: boolean;
      timestampMs: number;
    }
  | {
      type: "MUTEJOT_CAPTION_STATUS";
      platform: MeetingPlatform;
      containerFound: boolean;
    }
  | {
      type: "MUTEJOT_GET_ACTIVE_STATE";
    }
  | {
      type: "MUTEJOT_TOGGLE_CAPTURE";
      action: "toggle" | "pause" | "resume" | "stop";
    }
  | {
      type: "MUTEJOT_QUICK_TAG";
      tag: Exclude<UtteranceTag, "none">;
      noteText?: string;
      speaker?: string;
    }
  | {
      type: "MUTEJOT_ADD_MANUAL_UTTERANCE";
      meetingId?: string;
      speaker: string;
      text: string;
      tag: UtteranceTag;
      lang?: UiLanguage;
    }
  | {
      type: "MUTEJOT_OPEN_HUB";
      meetingId?: string;
    }
  | {
      type: "MUTEJOT_OPEN_SIDEBAR";
    }
  | {
      type: "MUTEJOT_HUD_COMMAND";
      command: "sync" | "flash";
      state?: ActiveSessionState;
      flashText?: string;
    }
  | {
      type: "MUTEJOT_MEETING_DELETED";
      meetingId: string;
    }
  | {
      type: "MUTEJOT_NOTIFY_UPDATE";
      meetingId?: string;
      reason: "caption" | "state" | "tag" | "delete" | "summary" | "edit";
      utteranceId?: string;
      tag?: UtteranceTag;
    }
  | {
      type: "MUTEJOT_BROADCAST_UPDATE";
      meetingId?: string;
      reason: "caption" | "state" | "tag" | "delete" | "summary" | "edit";
    };

export interface RuntimeResponse<T = unknown> {
  ok: boolean;
  data?: T;
  state?: ActiveSessionState;
  error?: string;
}

export function createId(prefix = "mj"): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  }
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

export function formatRelativeTime(relativeSec: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(relativeSec) ? relativeSec : 0));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const mm = String(mins).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  if (hrs > 0) {
    return `${String(hrs).padStart(2, "0")}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

export const MIN_SAFE_TIMESTAMP_MS = 946_684_800_000; // 2000-01-01T00:00:00Z
export const MAX_SAFE_TIMESTAMP_MS = 4_102_444_800_000; // 2100-01-01T00:00:00Z

export function clampTimestampMs(raw: unknown, fallback = Date.now()): number {
  if (
    typeof raw === "number" &&
    Number.isFinite(raw) &&
    raw >= MIN_SAFE_TIMESTAMP_MS &&
    raw <= MAX_SAFE_TIMESTAMP_MS
  ) {
    return Math.round(raw);
  }
  return fallback;
}

export function formatIsoTimestamp(timestampMs: number): string {
  const safe = clampTimestampMs(timestampMs);
  return new Date(safe).toISOString();
}

export function formatIsoDate(timestampMs: number): string {
  return formatIsoTimestamp(timestampMs).slice(0, 10);
}

export function formatDuration(startedAt: number, endedAt: number | null, fallbackSec = 0): string {
  let sec = Number.isFinite(fallbackSec) && fallbackSec > 0 ? Math.floor(fallbackSec) : 0;
  if (
    typeof endedAt === "number" &&
    Number.isFinite(endedAt) &&
    Number.isFinite(startedAt) &&
    endedAt > startedAt
  ) {
    sec = Math.max(sec, Math.round((endedAt - startedAt) / 1000));
  }
  if (sec < 60) return `${Math.max(1, sec)}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  if (mins < 60) return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remM = mins % 60;
  return `${hrs}h ${remM}m`;
}
