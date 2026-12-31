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

function computeCueRangeMs(
  utterances: readonly UtteranceRecord[],
  index: number,
  baseStartMs: number,
): { startMs: number; endMs: number } {
  const curr = utterances[index]!;
  const startMs = Math.max(0, curr.relativeSec * 1000);
  const words = Math.max(1, countWords(curr.text));
  const naturalDurationMs = Math.min(10_000, Math.max(1_800, Math.round((words / 2.6) * 1000)));

  let endMs = startMs + naturalDurationMs;
  const next = utterances[index + 1];
  if (next) {
    const nextStartMs = Math.max(
      startMs + 500,
      next.relativeSec * 1000 > startMs
        ? next.relativeSec * 1000
        : Math.max(0, next.timestampMs - baseStartMs),
    );
    if (nextStartMs > startMs) {
      endMs = Math.min(endMs, Math.max(startMs + 500, nextStartMs - 100));
    }
  }
  return { startMs, endMs };
}

function cleanCueText(speaker: string, text: string): string {
  const safeSpeaker = speaker.replace(/[\r\n]+/g, " ").trim();
  const safeText = text.replace(/[\r\n]+/g, " ").trim();
  return safeSpeaker ? `${safeSpeaker}: ${safeText}` : safeText;
}

export function exportSrt(utterances: readonly UtteranceRecord[]): string {
  if (!utterances.length) return "";
  const baseStartMs = utterances[0]!.timestampMs;
  const blocks: string[] = [];

  for (let i = 0; i < utterances.length; i++) {
    const u = utterances[i]!;
    const { startMs, endMs } = computeCueRangeMs(utterances, i, baseStartMs);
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
  const header = meetingTitle?.trim()
    ? `WEBVTT - ${meetingTitle.replace(/[\r\n]+/g, " ").trim()}`
    : "WEBVTT";

  if (!utterances.length) return `${header}\n`;

  const baseStartMs = utterances[0]!.timestampMs;
  const blocks: string[] = [header];

  for (let i = 0; i < utterances.length; i++) {
    const u = utterances[i]!;
    const { startMs, endMs } = computeCueRangeMs(utterances, i, baseStartMs);
    const safeSpeaker = u.speaker.replace(/[<>]/g, "").replace(/[\r\n]+/g, " ").trim();
    const safeText = u.text.replace(/[\r\n]+/g, " ").trim();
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
