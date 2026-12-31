/**
 * Offline Transcript Importer (`.srt`, `.vtt`, plain text) & Demo Meeting Generator (`src/core/transcript-parser.ts`).
 *
 * Lets users and AMO reviewers import existing transcripts or load a realistic demo call
 * in 1 click to test offline summaries and all 5 exporters without joining a live meeting.
 */
import { countWords, normalizeCaptionText, normalizeSpeakerName } from "./caption-merger.js";
import {
  createId,
  type MeetingBundle,
  type MeetingRecord,
  type UiLanguage,
  type UtteranceRecord,
  type UtteranceTag,
} from "../shared/types.js";

function parseTimestampToSec(raw: string): number {
  const clean = raw.trim().replace(",", ".");
  const parts = clean.split(":").map((p) => Number.parseFloat(p));
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 3) {
    return Math.max(0, Math.round(parts[0]! * 3600 + parts[1]! * 60 + parts[2]!));
  }
  if (parts.length === 2) {
    return Math.max(0, Math.round(parts[0]! * 60 + parts[1]!));
  }
  return Math.max(0, Math.round(parts[0] ?? 0));
}

function splitSpeakerAndText(rawLine: string): { speaker: string; text: string } {
  const clean = normalizeCaptionText(rawLine)
    // Strip WebVTT <v Speaker Name> tags
    .replace(/^<v\s+([^>]+)>/i, "$1: ")
    .replace(/<\/?[^>]+>/g, "");

  // Match "Alice Chen: We should..." or "张经理：明天前确认..."
  const colonMatch = /^([^:：\n]{1,48})[:：]\s*(.+)$/.exec(clean);
  if (colonMatch) {
    const candidateSpeaker = colonMatch[1]!.trim();
    // Avoid mistaking timestamps or URLs like "https://..." for a speaker name
    if (
      !/^https?$/i.test(candidateSpeaker) &&
      !/^\d{1,2}$/.test(candidateSpeaker) &&
      candidateSpeaker.split(/\s+/).length <= 5
    ) {
      return {
        speaker: normalizeSpeakerName(candidateSpeaker),
        text: normalizeCaptionText(colonMatch[2]!),
      };
    }
  }
  return { speaker: "Speaker", text: clean };
}

export interface ParsedTranscript {
  meeting: MeetingRecord;
  utterances: UtteranceRecord[];
}

/**
 * Parses `.srt`, `.vtt`, or plain-text transcripts into a local MuteJot meeting + utterances.
 */
export function parseTranscriptText(
  rawText: string,
  options: { title?: string; language?: UiLanguage; startedAt?: number } = {},
): ParsedTranscript {
  const content = String(rawText || "").replace(/^\uFEFF/, "").trim();
  const startedAt = options.startedAt ?? Date.now();
  const meetingId = createId("mtg");
  const title = (options.title || "Imported Transcript").trim().slice(0, 120) || "Imported Transcript";
  const language: UiLanguage = options.language ?? (/[\u4E00-\u9FFF]/.test(content) ? "zh-CN" : "en");

  const utterances: UtteranceRecord[] = [];
  if (!content) {
    return {
      meeting: {
        id: meetingId,
        title,
        platform: "imported",
        url: "",
        startedAt,
        endedAt: startedAt,
        language,
        participants: [],
        utteranceCount: 0,
        wordCount: 0,
        tags: [],
        status: "ended",
      },
      utterances,
    };
  }

  const isVttOrSrt =
    /^WEBVTT/i.test(content) ||
    /\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3}\s*-->\s*\d{1,2}:\d{2}/.test(content);

  if (isVttOrSrt) {
    const blocks = content.split(/\r?\n\r?\n+/);
    let fallbackSec = 0;
    for (const block of blocks) {
      const lines = block
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (lines.length === 0) continue;
      if (/^WEBVTT/i.test(lines[0]!) || /^NOTE\b/i.test(lines[0]!)) continue;

      const timeLineIdx = lines.findIndex((l) => l.includes("-->"));
      if (timeLineIdx === -1) continue;

      const timeLine = lines[timeLineIdx]!;
      const startPart = timeLine.split("-->")[0]?.trim() ?? "00:00:00.000";
      const relativeSec = parseTimestampToSec(startPart);
      fallbackSec = relativeSec;

      const bodyLines = lines.slice(timeLineIdx + 1);
      const joined = bodyLines.join(" ").trim();
      if (!joined) continue;

      const { speaker, text } = splitSpeakerAndText(joined);
      if (!text) continue;

      utterances.push({
        id: createId("utt"),
        meetingId,
        speaker,
        text,
        timestampMs: startedAt + relativeSec * 1000,
        relativeSec,
        tag: "none",
        pinned: false,
      });
    }
    void fallbackSec;
  } else {
    // Plain text: supports "[00:01:20] Alice: ...", "01:20 Alice: ...", "Alice: ...", or plain lines
    const lines = content.split(/\r?\n/);
    let seqSec = 0;
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;

      let relativeSec = seqSec;
      let rest = trimmed;

      const bracketTs = /^\[(\d{1,2}:\d{2}(?::\d{2})?)\]\s*(.+)$/.exec(trimmed);
      const bareTs = /^(\d{1,2}:\d{2}(?::\d{2})?)\s+(.+)$/.exec(trimmed);
      if (bracketTs) {
        relativeSec = parseTimestampToSec(bracketTs[1]!);
        rest = bracketTs[2]!;
      } else if (bareTs) {
        relativeSec = parseTimestampToSec(bareTs[1]!);
        rest = bareTs[2]!;
      } else {
        seqSec += 12;
      }

      const { speaker, text } = splitSpeakerAndText(rest);
      if (!text) continue;

      utterances.push({
        id: createId("utt"),
        meetingId,
        speaker,
        text,
        timestampMs: startedAt + relativeSec * 1000,
        relativeSec,
        tag: "none",
        pinned: false,
      });
    }
  }

  const participants = Array.from(new Set(utterances.map((u) => u.speaker)));
  const wordCount = utterances.reduce((sum, u) => sum + countWords(u.text), 0);
  const maxRelSec = utterances.reduce((m, u) => Math.max(m, u.relativeSec), 0);

  return {
    meeting: {
      id: meetingId,
      title,
      platform: "imported",
      url: "",
      startedAt,
      endedAt: startedAt + Math.max(60, maxRelSec + 10) * 1000,
      language,
      participants,
      utteranceCount: utterances.length,
      wordCount,
      tags: [],
      status: "ended",
    },
    utterances,
  };
}

/**
 * Generates a realistic demo meeting bundle so first-time users and AMO reviewers
 * can immediately test search, tagging, offline summaries, and all 5 exporters.
 */
export function createSampleMeetingBundle(lang: UiLanguage = "en"): MeetingBundle {
  const now = Date.now();
  const startedAt = now - 14 * 60 * 1000;
  const meetingId = createId("mtg");

  const entries: Array<{ speaker: string; sec: number; text: string; tag: UtteranceTag }> =
    lang === "zh-CN"
      ? [
          {
            speaker: "林然 (产品)",
            sec: 8,
            text: "大家早上好，今天主要对齐 Q3 发布节奏、客户私有化部署方案，以及官网帮助文档的交付时间。",
            tag: "none",
          },
          {
            speaker: "陈默 (研发)",
            sec: 42,
            text: "核心功能已经全部通过本地回归测试，我们决定本周四先发布 v0.1.0 公开版，不再额外加新需求。",
            tag: "decision",
          },
          {
            speaker: "周悦 (设计)",
            sec: 95,
            text: "我负责在明天下午 5 点前完成深浅双色主题和三张商店宣传图的最终定稿，并发给市场同事。",
            tag: "action",
          },
          {
            speaker: "林然 (产品)",
            sec: 148,
            text: "客户特别强调会议数据不能上传云端，我们的默认离线纪要和本地 Ollama 支持正好解决这个核心痛点。",
            tag: "highlight",
          },
          {
            speaker: "陈默 (研发)",
            sec: 210,
            text: "我会在周五前整理好 Firefox 和 Chrome 双端打包脚本，并安排安全合规自查。",
            tag: "action",
          },
          {
            speaker: "王凯 (客户成功)",
            sec: 275,
            text: "有两个客户问到：导出的 Word 文档是否可以直接在飞书和 WPS 里正常编辑表格？",
            tag: "question",
          },
          {
            speaker: "陈默 (研发)",
            sec: 320,
            text: "完全可以，我们用标准 OOXML 表格和 A4 排版生成 .docx，已确认在 Word、WPS 和 LibreOffice 均可直接编辑。",
            tag: "decision",
          },
          {
            speaker: "王凯 (客户成功)",
            sec: 385,
            text: "太好了，我来跟进这两位客户的试用反馈，下周一前把汇总表格同步到群里。",
            tag: "action",
          },
        ]
      : [
          {
            speaker: "Maya Lin (PM)",
            sec: 10,
            text: "Morning everyone! Today we are finalizing the Q3 v0.1.0 launch checklist, privacy positioning, and customer onboarding docs.",
            tag: "none",
          },
          {
            speaker: "David Park (Eng)",
            sec: 48,
            text: "All automated tests are green. We decided to ship v0.1.0 on Thursday with zero scope creep.",
            tag: "decision",
          },
          {
            speaker: "Elena Gomez (Design)",
            sec: 102,
            text: "I will finish the three store screenshots and verify dark mode contrast by tomorrow 5 PM.",
            tag: "action",
          },
          {
            speaker: "Maya Lin (PM)",
            sec: 165,
            text: "Enterprise prospects love that no bot joins their calls and offline summaries work without any cloud upload.",
            tag: "highlight",
          },
          {
            speaker: "David Park (Eng)",
            sec: 230,
            text: "I will update the reproducible build notes and share the final release checksums by Friday.",
            tag: "action",
          },
          {
            speaker: "Samira Patel (CS)",
            sec: 295,
            text: "Quick question: should we include an onboarding walkthrough for local Ollama users in the help guide?",
            tag: "question",
          },
          {
            speaker: "Maya Lin (PM)",
            sec: 350,
            text: "Agreed — let's include a short 3-step Ollama setup section. Samira, can you draft the follow-up email for beta teams by Monday?",
            tag: "decision",
          },
          {
            speaker: "Samira Patel (CS)",
            sec: 405,
            text: "Yes, I will send the beta customer follow-up email and collect feedback by Monday afternoon.",
            tag: "action",
          },
        ];

  const utterances: UtteranceRecord[] = entries.map((e) => ({
    id: createId("utt"),
    meetingId,
    speaker: e.speaker,
    text: e.text,
    timestampMs: startedAt + e.sec * 1000,
    relativeSec: e.sec,
    tag: e.tag,
    pinned: e.tag === "highlight",
  }));

  const participants = Array.from(new Set(utterances.map((u) => u.speaker)));
  const wordCount = utterances.reduce((sum, u) => sum + countWords(u.text), 0);

  return {
    meeting: {
      id: meetingId,
      title: lang === "zh-CN" ? "Q3 产品发布与隐私方案同步会（演示）" : "Q3 Product Launch & Privacy Sync (Demo)",
      platform: "google-meet",
      url: "https://meet.google.com/demo-sync-call",
      startedAt,
      endedAt: startedAt + 420 * 1000,
      language: lang,
      participants,
      utteranceCount: utterances.length,
      wordCount,
      tags: ["launch", "demo"],
      status: "ended",
    },
    utterances,
    summaries: [],
  };
}
