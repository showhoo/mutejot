/**
 * Standard SubRip (`.srt`) & WebVTT (`.vtt`) Subtitle Exporters (`src/export/srt-vtt-exporter.ts`).
 *
 * Produces exact `HH:MM:SS,mmm` (SRT) and `HH:MM:SS.mmm` (WebVTT) cue timelines
 * with non-overlapping end timestamps and speaker prefixes.
 */
import { countWords } from "../core/caption-merger.js";
import type { UtteranceRecord } from "../shared/types.js";

function pad2(n: number): string {
  return String(Math.floor(n)).padStart(2, "0");
}

function pad3(n: number): string {
  return String(Math.floor(n)).padStart(3, "0");
}

export function formatSrtTimestamp(totalMs: number): string {
  const safe = Math.max(0, Math.round(Number.isFinite(totalMs) ? totalMs : 0));
  const ms = safe % 1000;
  const totalSec = Math.floor(safe / 1000);
  const secs = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const mins = totalMin % 60;
  const hrs = Math.floor(totalMin / 60);
  return `${pad2(hrs)}:${pad2(mins)}:${pad2(secs)},${pad3(ms)}`;
}

export function formatVttTimestamp(totalMs: number): string {
  return formatSrtTimestamp(totalMs).replace(",", ".");
}

function computeCueTimings(
  utterances: readonly UtteranceRecord[],
): Array<{ startMs: number; endMs: number }> {
  const rawStarts = utterances.map((u) =>
    Number.isFinite(u.relativeSec) ? Math.max(0, Math.round(u.relativeSec * 1000)) : 0,
  );
  const timings: Array<{ startMs: number; endMs: number }> = [];
  let prevEndMs = 0;

  for (let i = 0; i < utterances.length; i++) {
    const curr = utterances[i]!;
    const startMs = Math.max(rawStarts[i] ?? 0, prevEndMs);
    const words = Math.max(1, countWords(curr.text || ""));
    const naturalDurationMs = Math.min(10_000, Math.max(1_800, Math.round((words / 2.6) * 1000)));

    let endMs = startMs + naturalDurationMs;
    const nextRawStartMs = i + 1 < rawStarts.length ? rawStarts[i + 1]! : undefined;
    if (nextRawStartMs !== undefined && nextRawStartMs > startMs) {
      endMs = Math.min(endMs, Math.max(startMs + 500, nextRawStartMs - 100));
    }
    if (endMs <= startMs) {
      endMs = startMs + 500;
    }

    timings.push({ startMs, endMs });
    prevEndMs = endMs;
  }

  return timings;
}

const UNSAFE_CUE_CTRL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

function sanitizeSrtCueFragment(raw: string): string {
  return String(raw || "")
    .replace(UNSAFE_CUE_CTRL_RE, "")
    .replace(/[\r\n\u0085\u2028\u2029]+/g, " ")
    .replace(/-{2,}>/g, "->")
    .trim();
}

function cleanCueText(speaker: string, text: string): string {
  const safeSpeaker = sanitizeSrtCueFragment(speaker);
  const safeText = sanitizeSrtCueFragment(text);
  return safeSpeaker ? `${safeSpeaker}: ${safeText}` : safeText;
}

function escapeVttCueText(raw: string): string {
  return String(raw || "")
    .replace(UNSAFE_CUE_CTRL_RE, "")
    .replace(/[\r\n\u0085\u2028\u2029]+/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .trim();
}

export function exportSrt(utterances: readonly UtteranceRecord[]): string {
  if (!utterances.length) return "";
  const timings = computeCueTimings(utterances);
  const blocks: string[] = [];

  for (let i = 0; i < utterances.length; i++) {
    const u = utterances[i]!;
    const { startMs, endMs } = timings[i]!;
    blocks.push(
      [
        String(i + 1),
        `${formatSrtTimestamp(startMs)} --> ${formatSrtTimestamp(endMs)}`,
        cleanCueText(u.speaker, u.text),
      ].join("\n"),
    );
  }
  return blocks.join("\n\n") + "\n";
}

export function exportVtt(utterances: readonly UtteranceRecord[], meetingTitle?: string): string {
  const safeTitle = String(meetingTitle || "")
    .replace(UNSAFE_CUE_CTRL_RE, "")
    .replace(/[\r\n\u0085\u2028\u2029]+/g, " ")
    .replace(/-{2,}>/g, "->")
    .trim();
  const header = safeTitle ? `WEBVTT - ${safeTitle}` : "WEBVTT";

  if (!utterances.length) return `${header}\n`;

  const timings = computeCueTimings(utterances);
  const blocks: string[] = [header];

  for (let i = 0; i < utterances.length; i++) {
    const u = utterances[i]!;
    const { startMs, endMs } = timings[i]!;
    const safeSpeaker = String(u.speaker || "")
      .replace(UNSAFE_CUE_CTRL_RE, "")
      .replace(/[\r\n\u0085\u2028\u2029]+/g, " ")
      .replace(/-{2,}>/g, "->")
      .replace(/[<>&]/g, "")
      .trim();
    const safeText = escapeVttCueText(u.text);
    blocks.push(
      [
        String(i + 1),
        `${formatVttTimestamp(startMs)} --> ${formatVttTimestamp(endMs)}`,
        safeSpeaker ? `<v ${safeSpeaker}>${safeText}` : safeText,
      ].join("\n"),
    );
  }

  return blocks.join("\n\n") + "\n";
}
