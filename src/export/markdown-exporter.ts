/**
 * Pure-TS Markdown Exporter (`src/export/markdown-exporter.ts`).
 *
 * Outputs Obsidian / Notion / GitHub-ready Markdown with YAML frontmatter,
 * executive summary, Action Items `- [ ]` checkboxes, speaker share table,
 * and full timestamped transcript.
 */
import { analyzeMeetingOffline } from "../ai/summarizer.js";
import { stripControlChars } from "../shared/dom-safe.js";
import { getPlatformLabel, getTagIcon, getTagLabel } from "../shared/i18n.js";
import {
  formatDuration,
  formatIsoDate,
  formatIsoTimestamp,
  formatRelativeTime,
  type MeetingRecord,
  type SummaryRecord,
  type UiLanguage,
  type UtteranceRecord,
} from "../shared/types.js";

function yamlEscape(val: string): string {
  const singleLine = String(val || "").replace(/[\r\n\u0085\u2028\u2029]+/g, " ");
  const safe = stripControlChars(singleLine).trim();
  return `"${safe.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

const MULTILINE_CTRL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

function singleLineMd(val: string): string {
  return stripControlChars(String(val || "").replace(/[\r\n\u0085\u2028\u2029]+/g, " ")).trim();
}

export interface MarkdownExportInput {
  meeting: MeetingRecord;
  utterances: readonly UtteranceRecord[];
  summary?: SummaryRecord | null;
  lang?: UiLanguage;
}

export function exportMarkdown(input: MarkdownExportInput): string {
  const { meeting, utterances, summary } = input;
  const lang: UiLanguage = input.lang ?? meeting.language;
  const isZh = lang === "zh-CN";
  const analysis = analyzeMeetingOffline(utterances);
  const dateIso = formatIsoTimestamp(meeting.startedAt);
  const dateOnly = formatIsoDate(meeting.startedAt);
  const maxRelSec = utterances.reduce(
    (m, u) => (Number.isFinite(u.relativeSec) ? Math.max(m, u.relativeSec) : m),
    0,
  );
  const durationLabel = formatDuration(meeting.startedAt, meeting.endedAt, maxRelSec);
  const participantMap = new Map<string, string>();
  for (const rawName of [...meeting.participants, ...utterances.map((u) => u.speaker)]) {
    const clean = singleLineMd(rawName);
    const key = clean.toLowerCase();
    if (clean && !participantMap.has(key)) participantMap.set(key, clean);
  }
  const participants = Array.from(participantMap.values());

  const safeTitle =
    stripControlChars(String(meeting.title || "Meeting Notes").replace(/[\r\n\u0085\u2028\u2029]+/g, " ")).trim() ||
    "Meeting Notes";

  const lines: string[] = [
    "---",
    `title: ${yamlEscape(meeting.title)}`,
    `platform: ${yamlEscape(getPlatformLabel(meeting.platform, lang))}`,
    `date: ${yamlEscape(dateIso)}`,
    `duration: ${yamlEscape(durationLabel)}`,
    `participants: [${participants.map((p) => yamlEscape(p)).join(", ")}]`,
    `utterances: ${utterances.length}`,
    `words: ${analysis.totalWords}`,
    `generator: "MuteJot"`,
    "---",
    "",
    `# ${safeTitle}`,
    "",
    isZh
      ? `- **来源**：${getPlatformLabel(meeting.platform, lang)} · **日期**：${dateOnly} · **时长**：${durationLabel} · **发言人**：${participants.length} 位 · **字/词数**：${analysis.totalWords}`
      : `- **Platform**: ${getPlatformLabel(meeting.platform, lang)} · **Date**: ${dateOnly} · **Duration**: ${durationLabel} · **Speakers**: ${participants.length} · **Words**: ${analysis.totalWords}`,
    "",
  ];

  // Action items checklist
  if (analysis.actions.length > 0) {
    lines.push(isZh ? "## 待办行动项" : "## Action Items", "");
    for (const a of analysis.actions) {
      const due = a.deadline ? (isZh ? ` *(截止：${a.deadline})*` : ` *(Due: ${a.deadline})*`) : "";
      lines.push(`- [ ] **${singleLineMd(a.speaker)}** \`${formatRelativeTime(a.relativeSec)}\`: ${singleLineMd(a.text)}${due}`);
    }
    lines.push("");
  }

  // Latest summary (if generated)
  if (summary?.markdown?.trim()) {
    const cleanSummary = summary.markdown
      .replace(MULTILINE_CTRL_RE, "")
      .replace(/[\u0085\u2028\u2029]+/g, " ")
      .trim();
    if (cleanSummary) {
      lines.push(isZh ? "## 会议纪要" : "## Summary", "", cleanSummary, "");
    }
  }

  // Speaker share table
  if (analysis.speakerStats.length > 0) {
    lines.push(
      isZh ? "## 发言占比" : "## Speaker Breakdown",
      "",
      isZh
        ? "| 发言人 | 发言次数 | 字/词数 | 占比 |"
        : "| Speaker | Turns | Words | Share |",
      "| --- | ---: | ---: | ---: |",
    );
    for (const s of analysis.speakerStats) {
      lines.push(
        `| ${singleLineMd(s.speaker).replace(/\|/g, "/")} | ${s.utteranceCount} | ${s.wordCount} | ${s.sharePercent.toFixed(1)}% |`,
      );
    }
    lines.push("");
  }

  // Full timestamped transcript
  lines.push(isZh ? "## 完整带时间戳逐字稿" : "## Full Timestamped Transcript", "");
  if (utterances.length === 0) {
    lines.push(isZh ? "*暂无字幕记录。*" : "*No transcript lines recorded.*");
  } else {
    for (const u of utterances) {
      const ts = formatRelativeTime(u.relativeSec);
      const tagBadge =
        u.tag !== "none" ? ` [${getTagIcon(u.tag)} ${getTagLabel(u.tag, lang)}]` : "";
      lines.push(`- \`[${ts}]\` **${singleLineMd(u.speaker)}**${tagBadge}: ${singleLineMd(u.text)}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}
