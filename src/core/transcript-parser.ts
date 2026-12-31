/**
 * Offline Transcript Importer (`.srt`, `.vtt`, plain text) & Demo Meeting Generator (`src/core/transcript-parser.ts`).
 *
 * Lets users and AMO reviewers import existing transcripts or load a realistic demo call
 * in 1 click to test offline summaries and all 5 exporters without joining a live meeting.
 */
import { countWords, normalizeCaptionText, normalizeSpeakerName } from "./caption-merger.js";
import { safeSlice } from "../shared/dom-safe.js";
import {
  createId,
  type MeetingBundle,
  type MeetingRecord,
  type UiLanguage,
  type UtteranceRecord,
  type UtteranceTag,
} from "../shared/types.js";

const CUE_TS_RE = /^\d+:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?$/;
const VTT_VOICE_TAG_RE =
  /^(?:<(?:i|b|u|c(?:\.[^>.\s]+)*|ruby|rt|lang)[^<>]*>\s*)*<v(?:\.[^>.\s]+)*\s+([^<>]+)>/i;

function decodeBasicEntities(raw: string): string {
  return raw
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&");
}

function parseTimestampToSec(raw: string): number | null {
  const clean = raw.trim().replace(",", ".");
  if (!CUE_TS_RE.test(clean)) return null;
  const parts = clean.split(":").map((p) => Number.parseFloat(p));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  if (parts.length === 3) {
    return Math.min(604_800, Math.max(0, Math.round(parts[0]! * 3600 + parts[1]! * 60 + parts[2]!)));
  }
  if (parts.length === 2) {
    return Math.min(604_800, Math.max(0, Math.round(parts[0]! * 60 + parts[1]!)));
  }
  return Math.min(604_800, Math.max(0, Math.round(parts[0] ?? 0)));
}

function stripSubtitleMarkup(raw: string): string {
  return decodeBasicEntities(
    raw
      // Strip inline WebVTT timestamps like <00:01:02.500>
      .replace(/<\d+:\d{2}(?::\d{2})?[.,]\d{1,3}>/g, "")
      // Strip WebVTT/SRT formatting tags (<i>, <b>, <u>, <c.color>, </v>, <font ...>, etc.)
      .replace(/<\/?(?:v(?:\.[^>.\s]+)*|c(?:\.[^>.\s]+)*|i|b|u|ruby|rt|lang|font)(?:\s+[^<>]*)?>/gi, "")
      // Strip any other leftover angle-bracket cue tags
      .replace(/<\/?[a-z][^<>]*>/gi, ""),
  );
}

function stripSrtFormattingTags(raw: string): string {
  return raw.replace(/<\/?(?:i|b|u|s|font)(?:\s+[^<>]*)?>/gi, "");
}

type CueMarkupMode = "vtt" | "srt" | "plain";

function splitSpeakerAndText(
  rawLine: string,
  mode: CueMarkupMode = "vtt",
): { speaker: string; text: string } {
  const normalizedRaw = normalizeCaptionText(rawLine);

  if (mode === "vtt") {
    // Check WebVTT voice tag at cue start (even wrapped in <i><v.cls Name>...</v></i>)
    const voiceMatch = VTT_VOICE_TAG_RE.exec(normalizedRaw);
    if (voiceMatch && voiceMatch[1]) {
      const voiceSpeaker = normalizeSpeakerName(decodeBasicEntities(voiceMatch[1]));
      const afterVoice = normalizedRaw.slice(voiceMatch[0].length);
      const cleanText = normalizeCaptionText(stripSubtitleMarkup(afterVoice));
      return { speaker: voiceSpeaker, text: cleanText };
    }
  }

  const clean =
    mode === "vtt"
      ? normalizeCaptionText(stripSubtitleMarkup(normalizedRaw))
      : mode === "srt"
        ? normalizeCaptionText(stripSrtFormattingTags(normalizedRaw))
        : normalizedRaw;

  // Match "Alice Chen: We should..." or "张经理：明天前确认..."
  const colonMatch = /^([^:：\n]{1,48})([:：])(\s*)(.+)$/.exec(clean);
  if (colonMatch && colonMatch[1] && colonMatch[4]) {
    const candidateSpeaker = colonMatch[1].trim();
    const colon = colonMatch[2]!;
    const sepSpace = colonMatch[3] ?? "";
    const candidateText = normalizeCaptionText(colonMatch[4]);
    const isUrl = candidateText.startsWith("//") || /^https?$/i.test(candidateSpeaker);
    const isDoubleColon = colon === ":" && !sepSpace && candidateText.startsWith(":");
    const isUriScheme =
      colon === ":" &&
      !sepSpace &&
      /(?:^|\s)(?:https?|ftps?|wss?|mailto|tel|urn|data|file|about)$/i.test(candidateSpeaker);
    const isHostPort =
      colon === ":" &&
      !sepSpace &&
      /[A-Za-z0-9.-]$/.test(candidateSpeaker) &&
      /^\d{2,5}(?:[/?#\s,.)]|$)/.test(candidateText);
    const isClockOrRatio =
      colon === ":" && !sepSpace && /\d$/.test(candidateSpeaker) && /^\d/.test(candidateText);
    // Avoid mistaking timestamps, clock ratios, host:port, :: operators, or URLs/URI schemes for a speaker name
    if (
      candidateSpeaker &&
      candidateText &&
      !isUrl &&
      !isDoubleColon &&
      !isUriScheme &&
      !isHostPort &&
      !isClockOrRatio &&
      !/^\d{1,3}$/.test(candidateSpeaker) &&
      candidateSpeaker.split(/\s+/).length <= 5
    ) {
      return {
        speaker: normalizeSpeakerName(candidateSpeaker),
        text: candidateText,
      };
    }
  }
  return { speaker: "Speaker", text: clean };
}

function parseCueBodyEntries(
  bodyLines: readonly string[],
  mode: "vtt" | "srt",
): Array<{ speaker: string; text: string }> {
  // If multiple lines carry separate <v Speaker> tags in WebVTT, preserve each speaker turn cleanly
  if (mode === "vtt") {
    const voiceLines = bodyLines.filter((l) => VTT_VOICE_TAG_RE.test(normalizeCaptionText(l)));
    if (voiceLines.length > 1) {
      const out: Array<{ speaker: string; text: string }> = [];
      for (const line of bodyLines) {
        const parsed = splitSpeakerAndText(line, "vtt");
        if (parsed.text) out.push(parsed);
      }
      return out;
    }
  }
  const joined = bodyLines.join(" ").trim();
  if (!joined) return [];
  const parsed = splitSpeakerAndText(joined, mode);
  return parsed.text ? [parsed] : [];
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
  const startedAt =
    typeof options.startedAt === "number" && Number.isFinite(options.startedAt)
      ? options.startedAt
      : Date.now();
  const meetingId = createId("mtg");
  const title =
    safeSlice((options.title || "Imported Transcript").trim(), 120) || "Imported Transcript";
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

  const isVtt =
    /^WEBVTT(?:\s|$|-)/i.test(content) ||
    /^[ \t]*\d+:\d{2}(?::\d{2})?\.\d{1,3}[ \t]*-->[ \t]*\d+:\d{2}/m.test(content);
  const isVttOrSrt =
    isVtt ||
    /^[ \t]*\d+:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?[ \t]*-->[ \t]*\d+:\d{2}/m.test(content);

  if (isVttOrSrt) {
    const cueMode: "vtt" | "srt" = isVtt ? "vtt" : "srt";
    const blocks = content.split(/\r?\n[ \t]*\r?\n+/);
    for (const block of blocks) {
      const lines = block
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (lines.length === 0) continue;
      if (/^(?:WEBVTT|NOTE|STYLE|REGION)(?:\b|$)/i.test(lines[0]!)) continue;

      const timeLineIdx = lines.findIndex((l) => l.includes("-->"));
      if (timeLineIdx === -1) continue;

      const timeLine = lines[timeLineIdx]!;
      const startPart = timeLine.split("-->")[0]?.trim() ?? "";
      const parsedSec = parseTimestampToSec(startPart);
      if (parsedSec === null) continue;

      const bodyLines = lines.slice(timeLineIdx + 1);
      const parsedEntries = parseCueBodyEntries(bodyLines, cueMode);
      for (const { speaker, text } of parsedEntries) {
        utterances.push({
          id: createId("utt"),
          meetingId,
          speaker,
          text,
          timestampMs: startedAt + parsedSec * 1000,
          relativeSec: parsedSec,
          tag: "none",
          pinned: false,
        });
      }
    }
  } else {
    // Plain text: supports "[01:02:20] Alice: ...", "01:20 Alice: ...", "Alice: ...", or plain lines
    const lines = content.split(/\r?\n/);
    let seqSec = 0;
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;

      let relativeSec = seqSec;
      let rest = trimmed;

      const bracketTs = /^\[(\d+:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\]\s*(.+)$/.exec(trimmed);
      const bareTs = /^(\d+:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\s+(.+)$/.exec(trimmed);
      if (bracketTs) {
        const parsed = parseTimestampToSec(bracketTs[1]!);
        if (parsed !== null) {
          relativeSec = parsed;
          seqSec = parsed + 10;
          rest = bracketTs[2]!;
        } else {
          seqSec += 12;
        }
      } else if (bareTs) {
        const parsed = parseTimestampToSec(bareTs[1]!);
        if (parsed !== null) {
          relativeSec = parsed;
          seqSec = parsed + 10;
          rest = bareTs[2]!;
        } else {
          seqSec += 12;
        }
      } else {
        seqSec += 12;
      }

      const { speaker, text } = splitSpeakerAndText(rest, "plain");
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

  const participantMap = new Map<string, string>();
  for (const u of utterances) {
    const key = u.speaker.toLowerCase();
    if (u.speaker && !participantMap.has(key)) participantMap.set(key, u.speaker);
  }
  const participants = Array.from(participantMap.values());
  const wordCount = utterances.reduce((sum, u) => sum + countWords(u.text), 0);
  const maxRelSec = utterances.reduce(
    (m, u) => (Number.isFinite(u.relativeSec) ? Math.max(m, u.relativeSec) : m),
    0,
  );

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
