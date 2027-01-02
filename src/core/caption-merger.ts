/**
 * Streaming Live Caption Deduplication, Incremental Revision Merger & Speaker Stats (`src/core/caption-merger.ts`).
 *
 * Handles rolling browser captions from Google Meet, Microsoft Teams, and Zoom Web:
 *   "We need" -> "We need to ship" -> "We need to ship Friday" -> "We need to ship Monday"
 * Merges in-place within an 8s same-speaker window when text extends a prefix, shares >= 0.55
 * overlap, or updates the same live DOM nodeKey; starts a new turn on speaker change or timeout.
 */
import { safeSlice } from "../shared/dom-safe.js";
import {
  createId,
  type RawCaptionInput,
  type SpeakerStat,
  type UtteranceRecord,
  type UtteranceTag,
} from "../shared/types.js";

export const DEFAULT_MERGE_WINDOW_MS = 8_000;
export const DEFAULT_OVERLAP_THRESHOLD = 0.55;

const ZERO_WIDTH_RE = /[\u200B\u200C\uFEFF]/g;
const BOUNDARY_ZWJ_RE = /(?:^|(?<=\s))\u200D+|\u200D+(?=\s|$)/g;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const CJK_CHAR_RE = /[\u4E00-\u9FFF\u3400-\u4DBF\u3040-\u30FF\uAC00-\uD7AF]/g;
const CJK_TEST_RE = /[\u4E00-\u9FFF\u3400-\u4DBF\u3040-\u30FF\uAC00-\uD7AF]/;
const PUNCT_RE = /[.,!?;:'"()[\]{}，。！？；：、“”‘’（）【】—–\-·…]/g;
const SINGLE_PUNCT_RE = /[.,!?;:'"()[\]{}，。！？；：、“”‘’（）【】—–\-·…]/;
const MAX_ROLLING_UTTERANCE_CHARS = 1_500;
const ROLLING_TAIL_WINDOW_CHARS = 400;

export function normalizeCaptionText(raw: string): string {
  if (!raw || typeof raw !== "string") return "";
  return raw
    .replace(LONE_SURROGATE_RE, "")
    .replace(ZERO_WIDTH_RE, "")
    .replace(BOUNDARY_ZWJ_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

function stripPunctuationForCompare(text: string): string {
  return normalizeCaptionText(text)
    .toLowerCase()
    .replace(PUNCT_RE, " ")
    .replace(/([\u4E00-\u9FFF\u3400-\u4DBF\u3040-\u30FF\uAC00-\uD7AF])\s+(?=[\u4E00-\u9FFF\u3400-\u4DBF\u3040-\u30FF\uAC00-\uD7AF])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeSpeakerName(raw: string): string {
  const cleaned = normalizeCaptionText(raw).replace(/[:：]+$/, "").trim();
  if (!cleaned) return "Speaker";
  return safeSlice(cleaned, 80);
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

/**
 * Tokenizes text into whitespace-delimited Latin words and overlapping CJK bigrams
 * (character shingles) so unrelated short Chinese sentences do not falsely match
 * longer utterances just by sharing common characters like「我/的/了/确」.
 */
function tokenizeForOverlap(text: string): string[] {
  const lower = stripPunctuationForCompare(text);
  const tokens: string[] = [];

  const cjkRuns = lower.match(/[\u4E00-\u9FFF\u3400-\u4DBF\u3040-\u30FF\uAC00-\uD7AF]+/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      tokens.push(run);
    } else {
      for (let i = 0; i < run.length - 1; i++) {
        tokens.push(run.slice(i, i + 2));
      }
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

function tokenizeWordsWithOffsets(text: string): Array<{ norm: string; end: number }> {
  const tokens: Array<{ norm: string; end: number }> = [];
  const re = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const norm = m[0].toLowerCase().replace(PUNCT_RE, "").trim();
    if (norm) tokens.push({ norm, end: re.lastIndex });
  }
  return tokens;
}

function isSubstantialTailRepeat(prevNorm: string, nextNorm: string): boolean {
  if (!prevNorm || !nextNorm || nextNorm.length >= prevNorm.length) return false;
  if (!prevNorm.endsWith(nextNorm)) return false;
  // Never drop valid short 1–2 word replies ("Yes", "OK", "Friday", "好的") just because
  // the prior utterance happened to end with that same word!
  if (CJK_TEST_RE.test(nextNorm)) {
    const cjkCount = (nextNorm.match(CJK_CHAR_RE) ?? []).length;
    return cjkCount >= 4;
  }
  const words = nextNorm.split(/\s+/).filter(Boolean);
  return words.length >= 3 && nextNorm.length >= 12;
}

/**
 * Stitches rolling subtitle overlays (e.g. Zoom `#live-transcription-subtitle`) where older words
 * drop off the front while new words arrive at the end:
 *   `"We decided to ship the v0.1 release"` + `"ship the v0.1 release on Friday"`
 *   -> `"We decided to ship the v0.1 release on Friday"`
 * Bounds tail scanning to O(1) and caps single-utterance growth so long monologues split cleanly.
 * Returns `null` when no clean suffix-prefix rolling overlap exists.
 */
export function stitchRollingCaption(prevText: string, nextText: string): string | null {
  const prev = normalizeCaptionText(prevText);
  const next = normalizeCaptionText(nextText);
  if (!prev || !next || prev === next) return null;
  if (prev.length >= MAX_ROLLING_UTTERANCE_CHARS) return null;

  const prevTail =
    prev.length > ROLLING_TAIL_WINDOW_CHARS ? prev.slice(-ROLLING_TAIL_WINDOW_CHARS) : prev;
  const prevNorm = stripPunctuationForCompare(prevTail);
  const nextNorm = stripPunctuationForCompare(next);
  if (!prevNorm || !nextNorm || nextNorm.startsWith(prevNorm) || prevNorm.endsWith(nextNorm)) {
    return null;
  }

  // 1. Word-level suffix-prefix overlap for Latin / space-separated captions (k >= 3 words)
  const ot = tokenizeWordsWithOffsets(prevTail);
  const nt = tokenizeWordsWithOffsets(next);
  if (ot.length >= 3 && nt.length >= 3) {
    const maxK = Math.min(ot.length, nt.length);
    for (let k = maxK; k >= 3; k--) {
      let match = true;
      for (let i = 0; i < k; i++) {
        if (ot[ot.length - k + i]!.norm !== nt[i]!.norm) {
          match = false;
          break;
        }
      }
      if (!match) continue;
      if (k === nt.length) return null; // tail-only repeat, no new words
      const suffix = next.slice(nt[k - 1]!.end).trimStart();
      if (!suffix) return null;
      return `${prev} ${suffix}`;
    }
  }

  // 2. Character-level suffix-prefix overlap for CJK rolling captions (k >= 4 chars)
  if (CJK_TEST_RE.test(prevTail) && CJK_TEST_RE.test(next)) {
    const stripForCjk = (s: string) => {
      const chars: Array<{ ch: string; end: number }> = [];
      for (let i = 0; i < s.length; i++) {
        const ch = s[i]!;
        if (!/\s/.test(ch) && !SINGLE_PUNCT_RE.test(ch)) {
          chars.push({ ch: ch.toLowerCase(), end: i + 1 });
        }
      }
      return chars;
    };
    const oc = stripForCjk(prevTail);
    const nc = stripForCjk(next);
    const maxK = Math.min(oc.length, nc.length);
    for (let k = maxK; k >= 4; k--) {
      let match = true;
      for (let i = 0; i < k; i++) {
        if (oc[oc.length - k + i]!.ch !== nc[i]!.ch) {
          match = false;
          break;
        }
      }
      if (!match) continue;
      if (k === nc.length) return null;
      const rawSuffix = next.slice(nc[k - 1]!.end);
      const suffix = rawSuffix.trimStart();
      if (!suffix) return null;
      const needsSpace =
        /^\s/.test(rawSuffix) &&
        (/[A-Za-z0-9]$/.test(prev) || /^[A-Za-z0-9]/.test(suffix));
      return needsSpace ? `${prev} ${suffix}` : `${prev}${suffix}`;
    }
  }

  return null;
}

/**
 * Computes similarity overlap in [0, 1] combining common-prefix ratio and token/bigram overlap
 * so both incremental word growth and tail-word revisions are cleanly detected in EN and CJK,
 * while preventing short unrelated utterances from overwriting longer captions.
 */
export function computeTextOverlap(prev: string, next: string): number {
  const a = stripPunctuationForCompare(prev);
  const b = stripPunctuationForCompare(next);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (b.startsWith(a)) {
    return 1;
  }

  // Common character prefix ratio against shorter string (weighted down if b shrank drastically)
  const minLen = Math.min(a.length, b.length);
  const maxLen = Math.max(a.length, b.length);
  let commonPrefix = 0;
  while (commonPrefix < minLen && a.charCodeAt(commonPrefix) === b.charCodeAt(commonPrefix)) {
    commonPrefix++;
  }
  // Never count a shared UTF-16 high surrogate of two distinct astral emoji as a prefix match
  if (commonPrefix > 0) {
    const lastMatched = a.charCodeAt(commonPrefix - 1);
    if (lastMatched >= 0xd800 && lastMatched <= 0xdbff) {
      commonPrefix--;
    }
  }
  const prefixRatio = b.length >= a.length * 0.8 ? commonPrefix / minLen : commonPrefix / maxLen;

  // Token / CJK-bigram overlap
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

  const dice = (2 * shared) / (tokA.length + tokB.length);
  // Only apply asymmetric containment when `next` is extending or nearly as long as `prev`
  if (b.length >= a.length * 0.85) {
    const containment = shared / Math.min(tokA.length, tokB.length);
    return Math.max(prefixRatio, containment * 0.9, dice);
  }
  return Math.max(prefixRatio, dice);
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
  private wordCountById = new Map<string, number>();
  private totalWordCount = 0;
  private participantOrder: string[] = [];
  private participantSet = new Set<string>();

  constructor(options: CaptionMergerOptions) {
    this.meetingId = options.meetingId;
    this.startedAt = Number.isFinite(options.startedAt) ? options.startedAt : Date.now();
    this.windowMs = options.windowMs ?? DEFAULT_MERGE_WINDOW_MS;
    this.overlapThreshold = options.overlapThreshold ?? DEFAULT_OVERLAP_THRESHOLD;
    if (options.initialUtterances?.length) {
      this.utterances = options.initialUtterances.map((u) => ({ ...u }));
      for (const u of this.utterances) {
        const ts = Number.isFinite(u.timestampMs) ? u.timestampMs : this.startedAt;
        const lastTouch =
          typeof u.updatedAtMs === "number" && Number.isFinite(u.updatedAtMs)
            ? u.updatedAtMs
            : ts;
        this.lastUpdatedAtById.set(u.id, lastTouch);
        this.updateWordCountFor(u.id, u.text);
        this.recordParticipant(normalizeSpeakerName(u.speaker));
      }
    }
  }

  private updateWordCountFor(id: string, nextText: string): void {
    const prev = this.wordCountById.get(id) ?? 0;
    const next = countWords(nextText);
    this.wordCountById.set(id, next);
    this.totalWordCount += next - prev;
  }

  private recordParticipant(speaker: string): void {
    const clean = speaker.trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!this.participantSet.has(key)) {
      this.participantSet.add(key);
      this.participantOrder.push(clean);
    }
  }

  getUtterances(): UtteranceRecord[] {
    return this.utterances.map((u) => ({ ...u }));
  }

  getUtteranceCount(): number {
    return this.utterances.length;
  }

  getParticipants(): string[] {
    return [...this.participantOrder];
  }

  getTotalWordCount(): number {
    return this.totalWordCount;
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
    const nextNorm = stripPunctuationForCompare(text);

    // 1. Check if matching an existing active nodeKey within window (Meet/Teams sometimes update penultimate block)
    if (nodeKey) {
      for (let i = this.utterances.length - 1; i >= Math.max(0, this.utterances.length - 4); i--) {
        const candidate = this.utterances[i]!;
        if (candidate.nodeKey === nodeKey && candidate.speaker.toLowerCase() === speaker.toLowerCase()) {
          const lastTouch = this.lastUpdatedAtById.get(candidate.id) ?? candidate.timestampMs;
          const deltaMs = ts - lastTouch;
          if (deltaMs >= -2_000 && deltaMs <= this.windowMs * 2) {
            if (candidate.text === text) {
              return { action: "ignored", utterance: null };
            }

            const prevNorm = stripPunctuationForCompare(candidate.text);
            const hasCjk = CJK_TEST_RE.test(prevNorm) || CJK_TEST_RE.test(nextNorm);

            // Guard against stale truncated prefixes or substantial rolling tail-only repeats
            if (
              prevNorm &&
              nextNorm &&
              (isSubstantialTailRepeat(prevNorm, nextNorm) ||
                (prevNorm.startsWith(nextNorm) &&
                  (prevNorm.length - nextNorm.length > (hasCjk ? 1 : 4) ||
                    nextNorm.length < prevNorm.length * 0.85)))
            ) {
              return { action: "ignored", utterance: null };
            }

            // Rolling subtitle window (Zoom persistent node drops front words as new words arrive)
            const stitched = stitchRollingCaption(candidate.text, text);
            if (stitched) {
              candidate.text = stitched;
              candidate.updatedAtMs = ts;
              this.updateWordCountFor(candidate.id, stitched);
              this.lastUpdatedAtById.set(candidate.id, ts);
              return { action: "updated", utterance: { ...candidate } };
            }

            // Pure extension or genuine in-place revision on the same live DOM node
            const isExtension = Boolean(nextNorm && prevNorm && nextNorm.startsWith(prevNorm));
            const isEarlyStub = prevNorm.length <= (hasCjk ? 4 : 12);
            const isRevision =
              nextNorm.length >= prevNorm.length * 0.65 &&
              (isEarlyStub || computeTextOverlap(candidate.text, text) >= 0.4);

            if (isExtension || isRevision) {
              candidate.text = text;
              candidate.updatedAtMs = ts;
              this.updateWordCountFor(candidate.id, text);
              this.lastUpdatedAtById.set(candidate.id, ts);
              return { action: "updated", utterance: { ...candidate } };
            }
            // Otherwise the DOM node (e.g., virtualized list item or fallback container root) was
            // recycled for a completely new unrelated sentence — do not destroy the prior turn.
            break;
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

      if (deltaMs >= -2_000 && deltaMs <= this.windowMs) {
        const prevNorm = stripPunctuationForCompare(latest.text);
        const hasCjk = CJK_TEST_RE.test(prevNorm) || CJK_TEST_RE.test(nextNorm);

        // Pure extension ("We need" -> "We need to ship", or punctuation insertion in CJK)
        if (nextNorm && prevNorm && nextNorm.startsWith(prevNorm)) {
          latest.text = text;
          latest.updatedAtMs = ts;
          if (nodeKey) latest.nodeKey = nodeKey;
          this.updateWordCountFor(latest.id, text);
          this.lastUpdatedAtById.set(latest.id, ts);
          return { action: "updated", utterance: { ...latest } };
        }

        // Ignore stale truncated prefix or substantial rolling tail-only repeat (never drop valid short replies!)
        if (
          prevNorm &&
          nextNorm &&
          (isSubstantialTailRepeat(prevNorm, nextNorm) ||
            (prevNorm.startsWith(nextNorm) &&
              (prevNorm.length - nextNorm.length > (hasCjk ? 1 : 4) ||
                nextNorm.length < prevNorm.length * 0.85)))
        ) {
          return { action: "ignored", utterance: null };
        }

        // Rolling subtitle window (old front words dropped while new words arrive at the tail)
        const stitched = stitchRollingCaption(latest.text, text);
        if (stitched) {
          latest.text = stitched;
          latest.updatedAtMs = ts;
          if (nodeKey) latest.nodeKey = nodeKey;
          this.updateWordCountFor(latest.id, stitched);
          this.lastUpdatedAtById.set(latest.id, ts);
          return { action: "updated", utterance: { ...latest } };
        }

        // Incremental revision / tail-word correction ("ship Friday" -> "ship Monday")
        // Guard against destructive length collapse so short new turns never wipe long captions.
        if (nextNorm.length >= prevNorm.length * 0.65) {
          const overlap = computeTextOverlap(latest.text, text);
          if (overlap >= this.overlapThreshold) {
            latest.text = text;
            latest.updatedAtMs = ts;
            if (nodeKey) latest.nodeKey = nodeKey;
            this.updateWordCountFor(latest.id, text);
            this.lastUpdatedAtById.set(latest.id, ts);
            return { action: "updated", utterance: { ...latest } };
          }
        }
      }
    }

    // 3. Otherwise append a fresh utterance turn with strictly monotonic timestampMs
    //    so same-batch captions never invert order when rehydrated from IndexedDB by primary key.
    const prevTs =
      this.utterances.length > 0 ? this.utterances[this.utterances.length - 1]!.timestampMs : -Infinity;
    const orderedTs = ts <= prevTs ? prevTs + 1 : ts;
    const relativeSec = Math.max(0, Math.round((orderedTs - this.startedAt) / 1000));
    const fresh: UtteranceRecord = {
      id: createId("utt"),
      meetingId: this.meetingId,
      speaker,
      text,
      timestampMs: orderedTs,
      relativeSec,
      tag: "none",
      pinned: false,
      ...(nodeKey ? { nodeKey } : {}),
    };
    this.utterances.push(fresh);
    this.lastUpdatedAtById.set(fresh.id, orderedTs);
    this.updateWordCountFor(fresh.id, text);
    this.recordParticipant(speaker);
    return { action: "appended", utterance: { ...fresh } };
  }

  /**
   * Appends a manual user note/utterance without deduplicating into live captions.
   */
  appendManual(
    speaker: string,
    text: string,
    tag: UtteranceTag = "none",
    timestampMs = Date.now(),
    relativeSecOverride?: number,
  ): UtteranceRecord | null {
    const cleanText = normalizeCaptionText(text);
    if (!cleanText) return null;
    const cleanSpeaker = normalizeSpeakerName(speaker);
    const ts = Number.isFinite(timestampMs) ? timestampMs : Date.now();
    const prevTs =
      this.utterances.length > 0 ? this.utterances[this.utterances.length - 1]!.timestampMs : -Infinity;
    const orderedTs = ts <= prevTs ? prevTs + 1 : ts;
    const relativeSec =
      typeof relativeSecOverride === "number" &&
      Number.isFinite(relativeSecOverride) &&
      relativeSecOverride >= 0
        ? Math.min(604_800, Math.round(relativeSecOverride))
        : Math.max(0, Math.round((orderedTs - this.startedAt) / 1000));
    const item: UtteranceRecord = {
      id: createId("utt"),
      meetingId: this.meetingId,
      speaker: cleanSpeaker,
      text: cleanText,
      timestampMs: orderedTs,
      relativeSec,
      tag,
      pinned: tag === "highlight",
    };
    this.utterances.push(item);
    this.lastUpdatedAtById.set(item.id, orderedTs);
    this.updateWordCountFor(item.id, cleanText);
    this.recordParticipant(cleanSpeaker);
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
