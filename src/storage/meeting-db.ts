/**
 * Atomic Local IndexedDB Vault (`mutejot_db` v1) & Hardened `.mutejot.json` Backup Engine (`src/storage/meeting-db.ts`).
 *
 * Stores:
 *  - `meetings`   (keyPath: `id`, indexes: `by_startedAt`, `by_platform`)
 *  - `utterances` (keyPath: `id`, indexes: `by_meetingId`, `by_meeting_ts`)
 *  - `summaries`  (keyPath: `id`, indexes: `by_meetingId`, `by_meeting_created`)
 *
 * Security:
 *  - Single-transaction cascade deletes prevent orphan records.
 *  - Backup serializer NEVER writes API keys or credentials.
 *  - Backup importer enforces size caps (25 MB), utterance caps (25,000), schema checks,
 *    URL sanitization, and prototype-pollution (`__proto__`/`constructor`/`prototype`) rejection.
 */
import { countWords, normalizeCaptionText, normalizeSpeakerName } from "../core/caption-merger.js";
import { sanitizeMeetingUrl, stripControlChars } from "../shared/dom-safe.js";
import {
  clampTimestampMs,
  createId,
  type MeetingBundle,
  type MeetingPlatform,
  type MeetingRecord,
  type SummaryProvider,
  type SummaryRecord,
  type SummaryTemplateId,
  type UiLanguage,
  type UtteranceRecord,
  type UtteranceTag,
} from "../shared/types.js";

export class StorageQuotaError extends Error {
  constructor(message = "Local browser storage quota exceeded") {
    super(message);
    this.name = "StorageQuotaError";
  }
}

export function isQuotaExceededError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof StorageQuotaError) return true;
  const name = typeof (err as { name?: unknown }).name === "string" ? (err as { name: string }).name : "";
  return name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED";
}

export const DB_NAME = "mutejot_db";
export const DB_VERSION = 1;

export const MAX_BACKUP_JSON_BYTES = 25 * 1024 * 1024;
export const MAX_BACKUP_MEETINGS = 500;
export const MAX_BACKUP_UTTERANCES = 25_000;
export const MAX_BACKUP_SUMMARIES = 2_000;

const VALID_PLATFORMS = new Set<MeetingPlatform>([
  "google-meet",
  "microsoft-teams",
  "zoom-web",
  "manual",
  "imported",
]);

const VALID_TAGS = new Set<UtteranceTag>([
  "none",
  "highlight",
  "action",
  "decision",
  "question",
]);

const VALID_PROVIDERS = new Set<SummaryProvider>([
  "offline",
  "openai",
  "anthropic",
  "gemini",
  "ollama",
]);

const VALID_TEMPLATES = new Set<SummaryTemplateId>([
  "executive",
  "actions",
  "sales-discovery",
  "eng-standup",
  "bilingual",
  "followup-email",
]);

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

let cachedDbPromise: Promise<IDBDatabase> | null = null;

export function openMeetingDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB is unavailable in this environment"));
  }
  if (cachedDbPromise) return cachedDbPromise;

  cachedDbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("meetings")) {
        const ms = db.createObjectStore("meetings", { keyPath: "id" });
        ms.createIndex("by_startedAt", "startedAt", { unique: false });
        ms.createIndex("by_platform", "platform", { unique: false });
      }
      if (!db.objectStoreNames.contains("utterances")) {
        const us = db.createObjectStore("utterances", { keyPath: "id" });
        us.createIndex("by_meetingId", "meetingId", { unique: false });
        us.createIndex("by_meeting_ts", ["meetingId", "timestampMs"], { unique: false });
      }
      if (!db.objectStoreNames.contains("summaries")) {
        const ss = db.createObjectStore("summaries", { keyPath: "id" });
        ss.createIndex("by_meetingId", "meetingId", { unique: false });
        ss.createIndex("by_meeting_created", ["meetingId", "createdAt"], { unique: false });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        cachedDbPromise = null;
      };
      db.onclose = () => {
        cachedDbPromise = null;
      };
      resolve(db);
    };
    req.onblocked = () => {
      cachedDbPromise = null;
      reject(new Error("IndexedDB upgrade blocked by another open MuteJot tab"));
    };
    req.onerror = () => {
      cachedDbPromise = null;
      reject(req.error ?? new Error("Failed to open mutejot_db"));
    };
  });

  return cachedDbPromise;
}

function wrapDbError(rawErr: unknown, fallback: string): Error {
  if (isQuotaExceededError(rawErr)) {
    return new StorageQuotaError();
  }
  return rawErr instanceof Error ? rawErr : new Error(fallback);
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(wrapDbError(tx.error, "IndexedDB transaction error"));
    tx.onabort = () => reject(wrapDbError(tx.error, "IndexedDB transaction aborted"));
  });
}

function reqValue<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request error"));
  });
}

export async function putMeeting(meeting: MeetingRecord): Promise<void> {
  const db = await openMeetingDb();
  const tx = db.transaction(["meetings"], "readwrite");
  tx.objectStore("meetings").put({
    ...meeting,
    url: sanitizeMeetingUrl(meeting.url),
  });
  await txDone(tx);
}

export async function getMeeting(meetingId: string): Promise<MeetingRecord | null> {
  const db = await openMeetingDb();
  const tx = db.transaction(["meetings"], "readonly");
  const val = await reqValue(tx.objectStore("meetings").get(meetingId));
  return (val as MeetingRecord | undefined) ?? null;
}

export async function listMeetings(): Promise<MeetingRecord[]> {
  const db = await openMeetingDb();
  const tx = db.transaction(["meetings"], "readonly");
  const all = (await reqValue(tx.objectStore("meetings").getAll())) as MeetingRecord[];
  return all.sort((a, b) => b.startedAt - a.startedAt);
}

export async function putUtterance(utterance: UtteranceRecord): Promise<void> {
  const db = await openMeetingDb();
  const tx = db.transaction(["utterances"], "readwrite");
  tx.objectStore("utterances").put(utterance);
  await txDone(tx);
}

export async function putMeetingAndUtterance(
  meeting: MeetingRecord,
  utterance: UtteranceRecord,
): Promise<void> {
  return putMeetingAndUtterances(meeting, [utterance]);
}

export async function putMeetingAndUtterances(
  meeting: MeetingRecord,
  utterances: readonly UtteranceRecord[],
): Promise<void> {
  const db = await openMeetingDb();
  const tx = db.transaction(["meetings", "utterances"], "readwrite");
  tx.objectStore("meetings").put({
    ...meeting,
    url: sanitizeMeetingUrl(meeting.url),
  });
  const uttStore = tx.objectStore("utterances");
  for (const u of utterances) {
    uttStore.put(u);
  }
  await txDone(tx);
}

/**
 * Pure helper that recomputes a meeting's participant list, utterance count,
 * and word count from its current utterances without mutating the original object.
 */
export function recomputeMeetingMetadata(
  meeting: MeetingRecord,
  utterances: readonly UtteranceRecord[],
): MeetingRecord {
  const participants = Array.from(new Set(utterances.map((u) => u.speaker).filter(Boolean)));
  const wordCount = utterances.reduce((sum, u) => sum + countWords(u.text), 0);
  return {
    ...meeting,
    participants,
    utteranceCount: utterances.length,
    wordCount,
  };
}

/**
 * Atomically deletes a single utterance and updates the parent meeting metadata in one transaction.
 */
export async function deleteUtteranceAndUpdateMeeting(
  meeting: MeetingRecord,
  utteranceId: string,
): Promise<void> {
  const db = await openMeetingDb();
  const tx = db.transaction(["meetings", "utterances"], "readwrite");
  tx.objectStore("utterances").delete(utteranceId);
  tx.objectStore("meetings").put({
    ...meeting,
    url: sanitizeMeetingUrl(meeting.url),
  });
  await txDone(tx);
}

/**
 * Pure helper that batch-renames every matching speaker (case-insensitive) across a meeting's utterances.
 */
export function renameSpeakerInUtterances(
  utterances: readonly UtteranceRecord[],
  oldSpeaker: string,
  newSpeaker: string,
): { utterances: UtteranceRecord[]; changed: UtteranceRecord[] } {
  const targetKey = normalizeSpeakerName(oldSpeaker).toLowerCase();
  const cleanNext = normalizeSpeakerName(newSpeaker);
  const changed: UtteranceRecord[] = [];
  const nextList = utterances.map((u) => {
    if (normalizeSpeakerName(u.speaker).toLowerCase() === targetKey) {
      const updated: UtteranceRecord = { ...u, speaker: cleanNext };
      changed.push(updated);
      return updated;
    }
    return u;
  });
  return { utterances: nextList, changed };
}

export async function listUtterancesByMeeting(meetingId: string): Promise<UtteranceRecord[]> {
  const db = await openMeetingDb();
  const tx = db.transaction(["utterances"], "readonly");
  const idx = tx.objectStore("utterances").index("by_meetingId");
  const items = (await reqValue(idx.getAll(IDBKeyRange.only(meetingId)))) as UtteranceRecord[];
  return items.sort((a, b) => a.timestampMs - b.timestampMs || a.relativeSec - b.relativeSec);
}

export async function putSummary(summary: SummaryRecord): Promise<void> {
  const db = await openMeetingDb();
  const tx = db.transaction(["summaries"], "readwrite");
  tx.objectStore("summaries").put(summary);
  await txDone(tx);
}

export async function listSummariesByMeeting(meetingId: string): Promise<SummaryRecord[]> {
  const db = await openMeetingDb();
  const tx = db.transaction(["summaries"], "readonly");
  const idx = tx.objectStore("summaries").index("by_meetingId");
  const items = (await reqValue(idx.getAll(IDBKeyRange.only(meetingId)))) as SummaryRecord[];
  return items.sort((a, b) => b.createdAt - a.createdAt);
}

export async function getMeetingBundle(meetingId: string): Promise<MeetingBundle | null> {
  const db = await openMeetingDb();
  const tx = db.transaction(["meetings", "utterances", "summaries"], "readonly");
  const meetingReq = tx.objectStore("meetings").get(meetingId);
  const uttReq = tx.objectStore("utterances").index("by_meetingId").getAll(IDBKeyRange.only(meetingId));
  const sumReq = tx.objectStore("summaries").index("by_meetingId").getAll(IDBKeyRange.only(meetingId));
  const [meeting, utterances, summaries] = await Promise.all([
    reqValue(meetingReq),
    reqValue(uttReq),
    reqValue(sumReq),
  ]);
  if (!meeting) return null;
  return {
    meeting: meeting as MeetingRecord,
    utterances: ((utterances as UtteranceRecord[]) ?? []).sort(
      (a, b) => a.timestampMs - b.timestampMs || a.relativeSec - b.relativeSec,
    ),
    summaries: ((summaries as SummaryRecord[]) ?? []).sort((a, b) => b.createdAt - a.createdAt),
  };
}

export async function saveMeetingBundle(bundle: MeetingBundle): Promise<void> {
  const db = await openMeetingDb();
  const tx = db.transaction(["meetings", "utterances", "summaries"], "readwrite");
  tx.objectStore("meetings").put({
    ...bundle.meeting,
    url: sanitizeMeetingUrl(bundle.meeting.url),
  });
  const uttStore = tx.objectStore("utterances");
  for (const u of bundle.utterances) {
    uttStore.put(u);
  }
  const sumStore = tx.objectStore("summaries");
  for (const s of bundle.summaries) {
    sumStore.put(s);
  }
  await txDone(tx);
}

/**
 * Atomic single-transaction cascade delete of a meeting and all its utterances & summaries.
 */
export async function deleteMeetingCascade(meetingId: string): Promise<void> {
  const db = await openMeetingDb();
  const tx = db.transaction(["meetings", "utterances", "summaries"], "readwrite");
  tx.objectStore("meetings").delete(meetingId);

  const uttStore = tx.objectStore("utterances");
  const uttKeys = await reqValue(uttStore.index("by_meetingId").getAllKeys(IDBKeyRange.only(meetingId)));
  for (const key of uttKeys) {
    uttStore.delete(key);
  }

  const sumStore = tx.objectStore("summaries");
  const sumKeys = await reqValue(sumStore.index("by_meetingId").getAllKeys(IDBKeyRange.only(meetingId)));
  for (const key of sumKeys) {
    sumStore.delete(key);
  }

  await txDone(tx);
}

// ============================================================================
// Pure Search & Filter Utilities (Unit Testable Without IndexedDB)
// ============================================================================
export interface MeetingFilterOptions {
  query?: string;
  platform?: MeetingPlatform | "all";
  tag?: string;
}

export function filterMeetings(
  meetings: readonly MeetingRecord[],
  options: MeetingFilterOptions = {},
): MeetingRecord[] {
  const q = (options.query || "").trim().toLowerCase();
  const platform = options.platform && options.platform !== "all" ? options.platform : null;
  const tag = (options.tag || "").trim().toLowerCase();

  return meetings.filter((m) => {
    if (platform && m.platform !== platform) return false;
    if (tag && !m.tags.some((tg) => tg.toLowerCase() === tag)) return false;
    if (!q) return true;
    return (
      m.title.toLowerCase().includes(q) ||
      m.participants.some((p) => p.toLowerCase().includes(q)) ||
      m.tags.some((tg) => tg.toLowerCase().includes(q))
    );
  });
}

export interface UtteranceFilterOptions {
  query?: string;
  speaker?: string;
  tag?: UtteranceTag | "all";
}

export function filterUtterances(
  utterances: readonly UtteranceRecord[],
  options: UtteranceFilterOptions = {},
): UtteranceRecord[] {
  const q = (options.query || "").trim().toLowerCase();
  const speaker = options.speaker && options.speaker !== "all" ? options.speaker.toLowerCase() : null;
  const tag = options.tag && options.tag !== "all" && options.tag !== "none" ? options.tag : null;

  return utterances.filter((u) => {
    if (speaker && u.speaker.toLowerCase() !== speaker) return false;
    if (tag && u.tag !== tag) return false;
    if (!q) return true;
    return u.text.toLowerCase().includes(q) || u.speaker.toLowerCase().includes(q);
  });
}

// ============================================================================
// Hardened `.mutejot.json` Backup Export & Import (Zero API Keys, Prototype-Safe)
// ============================================================================
export interface MuteJotBackupFile {
  format: "mutejot-backup";
  version: 1;
  exportedAt: string;
  bundles: MeetingBundle[];
}

/**
 * Serializes one or more meetings into a portable `.mutejot.json` backup string.
 * Explicitly whitelists fields so BYOK API keys and secrets can NEVER be exported.
 */
export function serializeMeetingBackup(bundles: readonly MeetingBundle[]): string {
  const cleanBundles: MeetingBundle[] = bundles.map((b) => ({
    meeting: {
      id: String(b.meeting.id),
      title: String(b.meeting.title),
      platform: VALID_PLATFORMS.has(b.meeting.platform) ? b.meeting.platform : "manual",
      url: sanitizeMeetingUrl(b.meeting.url),
      startedAt: Number(b.meeting.startedAt) || Date.now(),
      endedAt: b.meeting.endedAt === null ? null : Number(b.meeting.endedAt) || null,
      language: b.meeting.language === "zh-CN" ? "zh-CN" : "en",
      participants: Array.isArray(b.meeting.participants)
        ? b.meeting.participants.map((p) => normalizeSpeakerName(String(p)))
        : [],
      utteranceCount: b.utterances.length,
      wordCount: b.utterances.reduce((s, u) => s + countWords(u.text), 0),
      tags: Array.isArray(b.meeting.tags)
        ? b.meeting.tags.map((tg) => String(tg).slice(0, 40)).slice(0, 20)
        : [],
      status: "ended",
    },
    utterances: b.utterances.map((u) => ({
      id: String(u.id),
      meetingId: String(b.meeting.id),
      speaker: normalizeSpeakerName(u.speaker),
      text: normalizeCaptionText(u.text),
      timestampMs: Number(u.timestampMs) || b.meeting.startedAt,
      relativeSec: Math.max(0, Math.round(Number(u.relativeSec) || 0)),
      tag: VALID_TAGS.has(u.tag) ? u.tag : "none",
      pinned: Boolean(u.pinned),
    })),
    summaries: b.summaries.map((s) => ({
      id: String(s.id),
      meetingId: String(b.meeting.id),
      provider: VALID_PROVIDERS.has(s.provider) ? s.provider : "offline",
      ...(s.model ? { model: String(s.model).slice(0, 120) } : {}),
      templateId: VALID_TEMPLATES.has(s.templateId) ? s.templateId : "executive",
      markdown: String(s.markdown || ""),
      createdAt: Number(s.createdAt) || Date.now(),
    })),
  }));

  const payload: MuteJotBackupFile = {
    format: "mutejot-backup",
    version: 1,
    exportedAt: new Date().toISOString(),
    bundles: cleanBundles,
  };
  return JSON.stringify(payload, null, 2);
}

/**
 * Recursively detects forbidden prototype-pollution keys (`__proto__`, `constructor`, `prototype`)
 * on own enumerable properties of parsed JSON objects.
 */
function assertNoProtoPollution(value: unknown, depth = 0): void {
  if (depth > 20) {
    throw new Error("Backup JSON exceeds maximum nesting depth");
  }
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoProtoPollution(item, depth + 1);
    }
    return;
  }
  for (const key of Object.getOwnPropertyNames(value as Record<string, unknown>)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      throw new Error(`Rejected unsafe key "${key}" in backup JSON`);
    }
    assertNoProtoPollution((value as Record<string, unknown>)[key], depth + 1);
  }
}

/**
 * Safely parses and validates an untrusted `.mutejot.json` backup string.
 * Enforces byte size limit, schema version, prototype-pollution rejection, and record caps.
 */
export function parseMeetingBackupJson(
  rawJson: string,
  maxBytes = MAX_BACKUP_JSON_BYTES,
): MeetingBundle[] {
  if (typeof rawJson !== "string" || !rawJson.trim()) {
    throw new Error("Backup file is empty");
  }
  const byteLen = new TextEncoder().encode(rawJson).byteLength;
  if (byteLen > maxBytes) {
    throw new Error(`Backup file exceeds maximum allowed size (${maxBytes} bytes)`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("Invalid JSON syntax in backup file");
  }

  assertNoProtoPollution(parsed);

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Backup root must be a JSON object");
  }

  const root = parsed as Record<string, unknown>;
  if (root.format !== "mutejot-backup" || root.version !== 1) {
    throw new Error("Unsupported backup format or version");
  }

  const rawBundles = Array.isArray(root.bundles)
    ? root.bundles
    : root.meeting
      ? [root]
      : null;
  if (!rawBundles) {
    throw new Error("Backup file does not contain any meeting bundles");
  }
  if (rawBundles.length > MAX_BACKUP_MEETINGS) {
    throw new Error(`Backup exceeds maximum meeting limit (${MAX_BACKUP_MEETINGS})`);
  }

  let totalUtterances = 0;
  let totalSummaries = 0;
  const result: MeetingBundle[] = [];

  for (const item of rawBundles) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Invalid meeting bundle entry");
    }
    const obj = item as Record<string, unknown>;
    const m = obj.meeting as Record<string, unknown> | undefined;
    if (!m || typeof m !== "object" || Array.isArray(m)) {
      throw new Error("Missing meeting metadata inside bundle");
    }

    const meetingId = createId("mtg");
    const startedAt = clampTimestampMs(m.startedAt, Date.now());
    const clampedEnd =
      typeof m.endedAt === "number" ? clampTimestampMs(m.endedAt, -1) : -1;
    const endedAt = clampedEnd >= startedAt ? clampedEnd : null;
    const rawPlatform = typeof m.platform === "string" ? (m.platform as MeetingPlatform) : "imported";
    const platform: MeetingPlatform = VALID_PLATFORMS.has(rawPlatform) ? rawPlatform : "imported";
    const language: UiLanguage = m.language === "zh-CN" ? "zh-CN" : "en";
    const cleanTitle = stripControlChars(typeof m.title === "string" ? m.title : "").trim();
    const title = cleanTitle ? cleanTitle.slice(0, 160) : "Imported Meeting";
    const url = typeof m.url === "string" ? sanitizeMeetingUrl(m.url) : "";
    const tags = Array.isArray(m.tags)
      ? m.tags
          .filter((tg): tg is string => typeof tg === "string")
          .map((tg) => stripControlChars(tg).trim().slice(0, 40))
          .filter(Boolean)
          .slice(0, 20)
      : [];

    const rawUtterances = Array.isArray(obj.utterances) ? obj.utterances : [];
    const utterances: UtteranceRecord[] = [];
    for (const ru of rawUtterances) {
      if (!ru || typeof ru !== "object" || Array.isArray(ru)) continue;
      totalUtterances++;
      if (totalUtterances > MAX_BACKUP_UTTERANCES) {
        throw new Error(`Backup exceeds maximum utterance limit (${MAX_BACKUP_UTTERANCES})`);
      }
      const u = ru as Record<string, unknown>;
      const text = normalizeCaptionText(stripControlChars(typeof u.text === "string" ? u.text : "")).slice(0, 4000);
      if (!text) continue;
      const speaker = normalizeSpeakerName(stripControlChars(typeof u.speaker === "string" ? u.speaker : "Speaker"));
      const relativeSec =
        typeof u.relativeSec === "number" && Number.isFinite(u.relativeSec) && u.relativeSec >= 0
          ? Math.min(604_800, Math.round(u.relativeSec))
          : 0;
      const timestampMs = clampTimestampMs(u.timestampMs, startedAt + relativeSec * 1000);
      const rawTag = typeof u.tag === "string" ? (u.tag as UtteranceTag) : "none";
      const tag: UtteranceTag = VALID_TAGS.has(rawTag) ? rawTag : "none";

      utterances.push({
        id: createId("utt"),
        meetingId,
        speaker,
        text,
        timestampMs,
        relativeSec,
        tag,
        pinned: Boolean(u.pinned) || tag === "highlight",
      });
    }

    const rawSummaries = Array.isArray(obj.summaries) ? obj.summaries : [];
    const summaries: SummaryRecord[] = [];
    for (const rs of rawSummaries) {
      if (!rs || typeof rs !== "object" || Array.isArray(rs)) continue;
      totalSummaries++;
      if (totalSummaries > MAX_BACKUP_SUMMARIES) {
        throw new Error(`Backup exceeds maximum summary limit (${MAX_BACKUP_SUMMARIES})`);
      }
      const s = rs as Record<string, unknown>;
      const markdown = typeof s.markdown === "string" ? s.markdown.slice(0, 100_000) : "";
      if (!markdown.trim()) continue;
      const rawProv = typeof s.provider === "string" ? (s.provider as SummaryProvider) : "offline";
      const rawTpl = typeof s.templateId === "string" ? (s.templateId as SummaryTemplateId) : "executive";
      summaries.push({
        id: createId("sum"),
        meetingId,
        provider: VALID_PROVIDERS.has(rawProv) ? rawProv : "offline",
        ...(typeof s.model === "string" && stripControlChars(s.model).trim()
          ? { model: stripControlChars(s.model).trim().slice(0, 120) }
          : {}),
        templateId: VALID_TEMPLATES.has(rawTpl) ? rawTpl : "executive",
        markdown,
        createdAt: clampTimestampMs(s.createdAt, Date.now()),
      });
    }

    const participants = Array.from(new Set(utterances.map((u) => u.speaker)));
    const wordCount = utterances.reduce((sum, u) => sum + countWords(u.text), 0);

    result.push({
      meeting: {
        id: meetingId,
        title,
        platform,
        url,
        startedAt,
        endedAt,
        language,
        participants,
        utteranceCount: utterances.length,
        wordCount,
        tags,
        status: "ended",
      },
      utterances,
      summaries,
    });
  }

  return result;
}
