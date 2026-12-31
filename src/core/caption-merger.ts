/**
 * Streaming Live Caption Deduplication, Incremental Revision Merger & Speaker Stats (`src/core/caption-merger.ts`).
 *
 * Handles rolling browser captions from Google Meet, Microsoft Teams, and Zoom Web:
 *   "We need" -> "We need to ship" -> "We need to ship Friday" -> "We need to ship Monday"
 * Merges in-place within an 8s same-speaker window when text extends a prefix, shares >= 0.55
 * overlap, or updates the same live DOM nodeKey; starts a new turn on speaker change or timeout.
 */
import {
  createId,
  type RawCaptionInput,
  type SpeakerStat,
  type UtteranceRecord,
  type UtteranceTag,
} from "../shared/types.js";

export const DEFAULT_MERGE_WINDOW_MS = 8_000;
export const DEFAULT_OVERLAP_THRESHOLD = 0.55;

const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/g;
const CJK_CHAR_RE = /[\u4E00-\u9FFF\u3400-\u4DBF\u3040-\u30FF\uAC00-\uD7AF]/g;

export function normalizeCaptionText(raw: string): string {
  if (!raw || typeof raw !== "string") return "";
  return raw.replace(ZERO_WIDTH_RE, "").replace(/\s+/g, " ").trim();
}

export function normalizeSpeakerName(raw: string): string {
  const cleaned = normalizeCaptionText(raw).replace(/[:：]+$/, "").trim();
  if (!cleaned) return "Speaker";
  return cleaned.slice(0, 80);
}

/**
 * Counts words accurately across both Latin languages (whitespace-delimited words)
 * and CJK languages (each CJK character counts as 1 word token).
 */
export function countWords(text: string): number {
  const normalized = normalizeCaptionText(text);
  if (!normalized) return 0;
  const cjkMatches = normalized.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const withoutCjk = normalized.replace(CJK_CHAR_RE, " ").trim();
  const latinWords = withoutCjk ? withoutCjk.split(/\s+/).filter(Boolean).length : 0;
  return cjkCount + latinWords;
}

function tokenizeForOverlap(text: string): string[] {
  const lower = normalizeCaptionText(text)
    .toLowerCase()
    .replace(/[.,!?;:'"()[\]{}，。！？；：、“”‘’（）【】—–-]/g, " ");
  const tokens: string[] = [];
  for (const ch of lower) {
    if (CJK_CHAR_RE.test(ch)) {
      tokens.push(ch);
      CJK_CHAR_RE.lastIndex = 0;
    }
  }
  const nonCjk = lower.replace(CJK_CHAR_RE, " ").trim();
  if (nonCjk) {
    for (const w of nonCjk.split(/\s+/)) {
      if (w) tokens.push(w);
    }
  }
  return tokens;
}

/**
 * Computes similarity overlap in [0, 1] combining common-prefix ratio and token overlap
 * so both incremental word growth and tail-word revisions are cleanly detected.
 */
export function computeTextOverlap(prev: string, next: string): number {
  const a = normalizeCaptionText(prev).toLowerCase();
  const b = normalizeCaptionText(next).toLowerCase();
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (b.startsWith(a) || a.startsWith(b)) {
    return 1;
  }

  // Common character prefix ratio against shorter string
  const minLen = Math.min(a.length, b.length);
  let commonPrefix = 0;
  while (commonPrefix < minLen && a.charCodeAt(commonPrefix) === b.charCodeAt(commonPrefix)) {
    commonPrefix++;
  }
  const prefixRatio = commonPrefix / minLen;

  // Token overlap (Dice / containment ratio against smaller token set)
  const tokA = tokenizeForOverlap(a);
  const tokB = tokenizeForOverlap(b);
  if (tokA.length === 0 || tokB.length === 0) {
    return prefixRatio;
  }

  const freqA = new Map<string, number>();
  for (const tok of tokA) {
    freqA.set(tok, (freqA.get(tok) ?? 0) + 1);
  }
  let shared = 0;
  for (const tok of tokB) {
    const count = freqA.get(tok) ?? 0;
    if (count > 0) {
      shared++;
      freqA.set(tok, count - 1);
    }
  }

  const containment = shared / Math.min(tokA.length, tokB.length);
  const dice = (2 * shared) / (tokA.length + tokB.length);
  return Math.max(prefixRatio, containment * 0.9, dice);
}

export interface CaptionMergerOptions {
  meetingId: string;
  startedAt: number;
  windowMs?: number;
  overlapThreshold?: number;
  initialUtterances?: readonly UtteranceRecord[];
}

export interface MergeResult {
  action: "ignored" | "updated" | "appended";
  utterance: UtteranceRecord | null;
}

export class CaptionMerger {
  readonly meetingId: string;
  readonly startedAt: number;
  private readonly windowMs: number;
  private readonly overlapThreshold: number;
  private utterances: UtteranceRecord[] = [];
  private lastUpdatedAtById = new Map<string, number>();

  constructor(options: CaptionMergerOptions) {
    this.meetingId = options.meetingId;
    this.startedAt = options.startedAt;
    this.windowMs = options.windowMs ?? DEFAULT_MERGE_WINDOW_MS;
    this.overlapThreshold = options.overlapThreshold ?? DEFAULT_OVERLAP_THRESHOLD;
    if (options.initialUtterances?.length) {
      this.utterances = options.initialUtterances.map((u) => ({ ...u }));
      for (const u of this.utterances) {
        this.lastUpdatedAtById.set(u.id, u.timestampMs);
      }
    }
  }

  getUtterances(): UtteranceRecord[] {
    return this.utterances.map((u) => ({ ...u }));
  }

  getParticipants(): string[] {
    const seen = new Set<string>();
    for (const u of this.utterances) {
      if (u.speaker) seen.add(u.speaker);
    }
    return Array.from(seen);
  }

  getTotalWordCount(): number {
    let sum = 0;
    for (const u of this.utterances) {
      sum += countWords(u.text);
    }
    return sum;
  }

  /**
   * Ingests a raw caption snapshot from a live meeting DOM observer.
   */
  ingest(raw: RawCaptionInput): MergeResult {
    const text = normalizeCaptionText(raw.text);
    if (!text) return { action: "ignored", utterance: null };

    const speaker = normalizeSpeakerName(raw.speaker);
    const ts = Number.isFinite(raw.timestampMs) ? raw.timestampMs : Date.now();
    const nodeKey = raw.nodeKey?.trim() || undefined;

    // 1. Check if matching an existing active nodeKey within window (Meet/Teams sometimes update penultimate block)
    if (nodeKey) {
      for (let i = this.utterances.length - 1; i >= Math.max(0, this.utterances.length - 4); i--) {
        const candidate = this.utterances[i]!;
        if (candidate.nodeKey === nodeKey && candidate.speaker.toLowerCase() === speaker.toLowerCase()) {
          const lastTouch = this.lastUpdatedAtById.get(candidate.id) ?? candidate.timestampMs;
          if (ts - lastTouch <= this.windowMs * 2) {
            if (candidate.text === text) {
              return { action: "ignored", utterance: null };
            }
            candidate.text = text;
            this.lastUpdatedAtById.set(candidate.id, ts);
            return { action: "updated", utterance: { ...candidate } };
          }
        }
      }
    }

    // 2. Compare against latest utterance for same-speaker rolling caption deduplication
    const latest = this.utterances[this.utterances.length - 1];
    if (latest && latest.speaker.toLowerCase() === speaker.toLowerCase()) {
      const lastTouch = this.lastUpdatedAtById.get(latest.id) ?? latest.timestampMs;
      const deltaMs = ts - lastTouch;

      if (latest.text === text) {
        return { action: "ignored", utterance: null };
      }

      if (deltaMs >= 0 && deltaMs <= this.windowMs) {
        const prevLower = latest.text.toLowerCase();
        const nextLower = text.toLowerCase();

        // Pure extension ("We need" -> "We need to ship")
        if (nextLower.startsWith(prevLower)) {
          latest.text = text;
          if (nodeKey) latest.nodeKey = nodeKey;
          this.lastUpdatedAtById.set(latest.id, ts);
          return { action: "updated", utterance: { ...latest } };
        }

        // Ignore stale truncated prefix re-emitted by virtualized DOM
        if (prevLower.startsWith(nextLower) && latest.text.length - text.length > 4) {
          return { action: "ignored", utterance: null };
        }

        // Incremental revision / tail-word correction ("ship Friday" -> "ship Monday")
        const overlap = computeTextOverlap(latest.text, text);
        if (overlap >= this.overlapThreshold) {
          latest.text = text;
          if (nodeKey) latest.nodeKey = nodeKey;
          this.lastUpdatedAtById.set(latest.id, ts);
          return { action: "updated", utterance: { ...latest } };
        }
      }
    }

    // 3. Otherwise append a fresh utterance turn
    const relativeSec = Math.max(0, Math.round((ts - this.startedAt) / 1000));
    const fresh: UtteranceRecord = {
      id: createId("utt"),
      meetingId: this.meetingId,
      speaker,
      text,
      timestampMs: ts,
      relativeSec,
      tag: "none",
      pinned: false,
      ...(nodeKey ? { nodeKey } : {}),
    };
    this.utterances.push(fresh);
    this.lastUpdatedAtById.set(fresh.id, ts);
    return { action: "appended", utterance: { ...fresh } };
  }

  /**
   * Appends a manual user note/utterance without deduplicating into live captions.
   */
  appendManual(speaker: string, text: string, tag: UtteranceTag = "none", timestampMs = Date.now()): UtteranceRecord | null {
    const cleanText = normalizeCaptionText(text);
    if (!cleanText) return null;
    const cleanSpeaker = normalizeSpeakerName(speaker);
    const relativeSec = Math.max(0, Math.round((timestampMs - this.startedAt) / 1000));
    const item: UtteranceRecord = {
      id: createId("utt"),
      meetingId: this.meetingId,
      speaker: cleanSpeaker,
      text: cleanText,
      timestampMs,
      relativeSec,
      tag,
      pinned: tag === "highlight",
    };
    this.utterances.push(item);
    this.lastUpdatedAtById.set(item.id, timestampMs);
    return { ...item };
  }

  tagUtterance(utteranceId: string, tag: UtteranceTag): UtteranceRecord | null {
    const found = this.utterances.find((u) => u.id === utteranceId);
    if (!found) return null;
    found.tag = tag;
    found.pinned = tag === "highlight";
    return { ...found };
  }

  tagLatest(tag: UtteranceTag): UtteranceRecord | null {
    const latest = this.utterances[this.utterances.length - 1];
    if (!latest) return null;
    latest.tag = tag;
    latest.pinned = tag === "highlight";
    return { ...latest };
  }
}

/**
 * Computes per-speaker turn count, word count, share percentage, and estimated talk seconds.
 */
export function computeSpeakerStats(utterances: readonly UtteranceRecord[]): SpeakerStat[] {
  if (!utterances.length) return [];

  const buckets = new Map<
    string,
    { speaker: string; utteranceCount: number; wordCount: number; estimatedSeconds: number }
  >();

  let totalWords = 0;

  for (let i = 0; i < utterances.length; i++) {
    const u = utterances[i]!;
    const speaker = normalizeSpeakerName(u.speaker);
    const key = speaker.toLowerCase();
    const words = Math.max(1, countWords(u.text));
    totalWords += words;

    // Estimate speaking duration from word count (~2.4 words/sec), capped by gap to next utterance
    let estSec = Math.max(2, Math.round(words / 2.4));
    const next = utterances[i + 1];
    if (next && next.timestampMs > u.timestampMs) {
      const gapSec = Math.round((next.timestampMs - u.timestampMs) / 1000);
      if (gapSec >= 1 && gapSec <= 45) {
        estSec = Math.min(estSec, Math.max(2, gapSec));
      }
    }

    const existing = buckets.get(key);
    if (existing) {
      existing.utteranceCount += 1;
      existing.wordCount += words;
      existing.estimatedSeconds += estSec;
    } else {
      buckets.set(key, {
        speaker,
        utteranceCount: 1,
        wordCount: words,
        estimatedSeconds: estSec,
      });
    }
  }

  const stats: SpeakerStat[] = Array.from(buckets.values())
    .sort((a, b) => b.wordCount - a.wordCount || b.utteranceCount - a.utteranceCount)
    .map((entry) => ({
      ...entry,
      sharePercent: totalWords > 0 ? Math.round((entry.wordCount / totalWords) * 1000) / 10 : 0,
    }));

  return stats;
}
