/**
 * Dual-Mode Meeting Summary Engine (`src/ai/summarizer.ts`):
 *
 * 1. Built-in 100% Offline Extractive Summary Engine (Default, Zero Network, Zero API Key):
 *    Extracts Decisions, Action Items (EN + ZH commitment verbs & deadlines), Highlights,
 *    Open Questions, Key Topics, and Speaker Share Table.
 *
 * 2. Optional BYOK AI Direct Client:
 *    Supports OpenAI / OpenAI-compatible (DeepSeek, Groq, OpenRouter, custom Base URL),
 *    Anthropic Claude, Google Gemini, and Local Ollama (`http://127.0.0.1:11434/api/chat`).
 *    Zero proxy servers; API keys stay strictly on-device in `storage.local` and are never logged.
 */
import { computeSpeakerStats, countWords } from "../core/caption-merger.js";
import { getPlatformLabel, getTemplateLabel } from "../shared/i18n.js";
import { extractOriginPattern } from "../shared/platform.js";
import {
  formatDuration,
  formatRelativeTime,
  type ByokSettings,
  type MeetingRecord,
  type SpeakerStat,
  type SummaryTemplateId,
  type UiLanguage,
  type UtteranceRecord,
} from "../shared/types.js";

// ============================================================================
// 1. Offline Extractive NLP Heuristics (EN + ZH, Zero Network)
// ============================================================================
const DECISION_PATTERNS = [
  /\b(?:decided|agreed|approved|confirmed|finalized|resolved|let'?s go with|we will use|signed off|consensus)\b/i,
  /(?:决定|敲定|定下来|达成一致|确认采用|同意|拍板|最终方案|不再额外)/,
];

const ACTION_PATTERNS = [
  /\b(?:i will|i'll|we will|we'll|will send|will prepare|will update|will share|will finish|will follow up|will review|will schedule|will draft|action item|todo|to-do|follow up|follow-up|can you|please send|please update|assigned to|owner)\b/i,
  /(?:我负责|我来|我会|负责|跟进|发给|安排|提交|更新|整理|推进|完成|确认一下|同步到|明天前|本周|下周|月底前|今天下班前)/,
];

const DEADLINE_PATTERNS = [
  /\b(?:by\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|today|eod|end of day|end of week|next week|this week|\d{1,2}\/\d{1,2}|[a-z]{3,9}\s+\d{1,2})|tomorrow(?:\s+\d{1,2}\s*(?:am|pm))?|next week|this friday|eod|asap)\b/i,
  /(?:明天(?:上午|下午|晚上)?(?:\d{1,2}点)?前?|今天(?:下班)?前|本周[一二三四五六日天]前?|下周[一二三四五六日天]前?|周[一二三四五六日天]前|\d{1,2}月\d{1,2}[日号]前?)/,
];

const QUESTION_START_RE =
  /^(?:how|what|when|where|why|who|should we|could we|can we|do we|is there|are we|would it)\b/i;
const ZH_QUESTION_RE = /(?:是否|怎么|什么时候|能不能|会不会|有没有|吗[？?]?$|呢[？?]?$)/;

const EN_STOPWORDS = new Set([
  "the", "and", "for", "that", "this", "with", "from", "have", "will", "would", "could", "should",
  "about", "there", "their", "they", "them", "been", "were", "what", "when", "where", "which",
  "while", "into", "just", "also", "more", "some", "than", "then", "very", "your", "ours", "ourselves",
  "everyone", "today", "morning", "hello", "thanks", "thank", "please", "yeah", "okay", "right",
  "like", "think", "going", "need", "make", "sure", "good", "great", "quick", "can", "are", "not",
  "but", "all", "our", "you", "let", "its", "has", "had", "was", "one", "two", "out", "get", "see",
]);

const ZH_STOPWORDS = new Set([
  "我们", "大家", "今天", "这个", "那个", "一个", "可以", "已经", "主要", "以及", "非常", "需要",
  "一下", "没有", "还是", "就是", "进行", "通过", "完全", "特别", "然后", "因为", "所以", "如果",
  "但是", "关于", "目前", "这里", "那里", "他们", "你们", "自己", "好的", "太好", "谢谢", "早上",
]);

export interface ExtractedActionItem {
  speaker: string;
  text: string;
  deadline: string | null;
  relativeSec: number;
}

export interface OfflineAnalysis {
  decisions: UtteranceRecord[];
  actions: ExtractedActionItem[];
  highlights: UtteranceRecord[];
  questions: UtteranceRecord[];
  topics: string[];
  speakerStats: SpeakerStat[];
  totalWords: number;
}

export function detectDeadline(text: string): string | null {
  for (const re of DEADLINE_PATTERNS) {
    const m = re.exec(text);
    if (m && m[0]) return m[0].trim();
  }
  return null;
}

export function isDecisionUtterance(u: UtteranceRecord): boolean {
  if (u.tag === "decision") return true;
  return DECISION_PATTERNS.some((re) => re.test(u.text));
}

export function isActionUtterance(u: UtteranceRecord): boolean {
  if (u.tag === "action") return true;
  return ACTION_PATTERNS.some((re) => re.test(u.text));
}

export function isQuestionUtterance(u: UtteranceRecord): boolean {
  if (u.tag === "question") return true;
  const trimmed = u.text.trim();
  if (trimmed.endsWith("?") || trimmed.endsWith("？")) return true;
  return QUESTION_START_RE.test(trimmed) || ZH_QUESTION_RE.test(trimmed);
}

export function extractKeyTopics(utterances: readonly UtteranceRecord[], maxTopics = 6): string[] {
  const counts = new Map<string, number>();

  for (const u of utterances) {
    const weight = u.tag !== "none" || u.pinned ? 2 : 1;

    // English words (>= 4 chars)
    const enWords = u.text.match(/[A-Za-z][A-Za-z0-9.+-]{2,}/g) ?? [];
    for (const raw of enWords) {
      const low = raw.toLowerCase();
      if (low.length < 3 || EN_STOPWORDS.has(low)) continue;
      counts.set(raw.length <= 5 && raw === raw.toUpperCase() ? raw : low, (counts.get(low) ?? 0) + weight);
    }

    // Chinese 2-to-4 char contiguous runs (extracted via sliding bigrams/trigrams on CJK segments)
    const cjkSegments = u.text.match(/[\u4E00-\u9FFF]{2,}/g) ?? [];
    for (const seg of cjkSegments) {
      if (seg.length <= 4) {
        if (!ZH_STOPWORDS.has(seg)) {
          counts.set(seg, (counts.get(seg) ?? 0) + weight);
        }
      } else {
        for (let i = 0; i <= seg.length - 2; i += 2) {
          const gram = seg.slice(i, i + 2);
          if (!ZH_STOPWORDS.has(gram)) {
            counts.set(gram, (counts.get(gram) ?? 0) + weight);
          }
        }
      }
    }
  }

  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, maxTopics)
    .map(([term]) => term);
}

export function analyzeMeetingOffline(utterances: readonly UtteranceRecord[]): OfflineAnalysis {
  const highlights: UtteranceRecord[] = [];
  const decisions: UtteranceRecord[] = [];
  const actions: ExtractedActionItem[] = [];
  const questions: UtteranceRecord[] = [];

  for (const u of utterances) {
    if (u.tag === "highlight" || u.pinned) {
      highlights.push(u);
    }
    if (isDecisionUtterance(u)) {
      decisions.push(u);
    }
    if (isActionUtterance(u)) {
      actions.push({
        speaker: u.speaker,
        text: u.text,
        deadline: detectDeadline(u.text),
        relativeSec: u.relativeSec,
      });
    }
    if (isQuestionUtterance(u)) {
      questions.push(u);
    }
  }

  const speakerStats = computeSpeakerStats(utterances);
  const totalWords = utterances.reduce((sum, u) => sum + countWords(u.text), 0);
  const topics = extractKeyTopics(utterances, 6);

  return {
    decisions,
    actions,
    highlights,
    questions,
    topics,
    speakerStats,
    totalWords,
  };
}

function buildSpeakerShareMarkdown(stats: readonly SpeakerStat[], isZh: boolean): string[] {
  if (!stats.length) return [];
  const lines = isZh
    ? [
        "## 发言占比统计",
        "",
        "| 发言人 | 发言轮次 | 字/词数 | 占比 | 约计时长 |",
        "| --- | ---: | ---: | ---: | ---: |",
      ]
    : [
        "## Speaker Share",
        "",
        "| Speaker | Turns | Words | Share | Est. Time |",
        "| --- | ---: | ---: | ---: | ---: |",
      ];
  for (const s of stats) {
    const safeSpeaker = s.speaker.replace(/\|/g, "/");
    lines.push(
      `| ${safeSpeaker} | ${s.utteranceCount} | ${s.wordCount} | ${s.sharePercent.toFixed(1)}% | ~${s.estimatedSeconds}s |`,
    );
  }
  lines.push("");
  return lines;
}

/**
 * Generates a structured Markdown meeting summary 100% offline with zero network calls or API keys.
 */
export function generateOfflineSummary(
  meeting: MeetingRecord,
  utterances: readonly UtteranceRecord[],
  templateId: SummaryTemplateId = "executive",
  lang: UiLanguage = meeting.language,
): string {
  const isZh = lang === "zh-CN";
  const analysis = analyzeMeetingOffline(utterances);
  const dateStr = new Date(meeting.startedAt).toISOString().slice(0, 10);
  const maxRelSec = utterances.reduce((m, u) => Math.max(m, u.relativeSec), 0);
  const durationLabel = formatDuration(meeting.startedAt, meeting.endedAt, maxRelSec);
  const platformLabel = getPlatformLabel(meeting.platform, lang);

  if (utterances.length === 0) {
    return isZh
      ? `# ${meeting.title}\n\n> 暂无字幕内容。请在会议中开启 CC 字幕，或手动添加笔记后再生成纪要。`
      : `# ${meeting.title}\n\n> No transcript lines yet. Turn on CC captions during your call or add manual notes to generate a summary.`;
  }

  // Follow-up email template
  if (templateId === "followup-email") {
    const lines: string[] = [];
    if (isZh) {
      lines.push(`# 邮件主题：${meeting.title} — 会后总结与下一步 (${dateStr})`, "");
      lines.push("各位好：", "");
      lines.push(
        `感谢今天参与「${meeting.title}」（${platformLabel}，时长约 ${durationLabel}，共 ${analysis.speakerStats.length} 位参会者）。以下是本次沟通的核心结论与待办安排：`,
        "",
      );
      if (analysis.decisions.length > 0) {
        lines.push("## 已确认决策");
        for (const d of analysis.decisions) {
          lines.push(`- **${d.speaker}** (${formatRelativeTime(d.relativeSec)}): ${d.text}`);
        }
        lines.push("");
      }
      lines.push("## 下一步行动项");
      if (analysis.actions.length > 0) {
        for (const a of analysis.actions) {
          const due = a.deadline ? ` *(时间：${a.deadline})*` : "";
          lines.push(`- [ ] **${a.speaker}**: ${a.text}${due}`);
        }
      } else {
        lines.push("- [ ] 本次沟通未检测到明确待办，如有遗漏请直接回复补充。");
      }
      lines.push("");
      if (analysis.questions.length > 0) {
        lines.push("## 待确认问题");
        for (const q of analysis.questions) {
          lines.push(`- **${q.speaker}**: ${q.text}`);
        }
        lines.push("");
      }
      lines.push("如有任何需要补充或调整的地方，欢迎随时回复。", "", "祝好！");
    } else {
      lines.push(`# Subject: ${meeting.title} — Recap & Next Steps (${dateStr})`, "");
      lines.push("Hi everyone,", "");
      lines.push(
        `Thanks for joining **${meeting.title}** (${platformLabel}, ~${durationLabel}, ${analysis.speakerStats.length} speakers). Here is a quick recap of what we decided and our next steps:`,
        "",
      );
      if (analysis.decisions.length > 0) {
        lines.push("## Key Decisions");
        for (const d of analysis.decisions) {
          lines.push(`- **${d.speaker}** (${formatRelativeTime(d.relativeSec)}): ${d.text}`);
        }
        lines.push("");
      }
      lines.push("## Action Items");
      if (analysis.actions.length > 0) {
        for (const a of analysis.actions) {
          const due = a.deadline ? ` *(Due: ${a.deadline})*` : "";
          lines.push(`- [ ] **${a.speaker}**: ${a.text}${due}`);
        }
      } else {
        lines.push("- [ ] No explicit action items detected — reply if anything should be tracked.");
      }
      lines.push("");
      if (analysis.questions.length > 0) {
        lines.push("## Open Questions");
        for (const q of analysis.questions) {
          lines.push(`- **${q.speaker}**: ${q.text}`);
        }
        lines.push("");
      }
      lines.push("Please reply if anything needs adjustment.", "", "Best regards,");
    }
    return lines.join("\n").trim();
  }

  // Bilingual template outputs concise EN + ZH sections
  if (templateId === "bilingual") {
    const enPart = generateOfflineSummary(meeting, utterances, "executive", "en");
    const zhPart = generateOfflineSummary(meeting, utterances, "executive", "zh-CN");
    return `${enPart}\n\n---\n\n${zhPart}`;
  }

  // Standard structured templates (`executive`, `actions`, `sales-discovery`, `eng-standup`)
  const lines: string[] = [];
  const tplName = getTemplateLabel(templateId, lang);

  lines.push(`# ${meeting.title} — ${tplName}`, "");
  lines.push(
    isZh
      ? `> **模式**：100% 本地离线纪要 · **来源**：${platformLabel} · **日期**：${dateStr} · **时长**：${durationLabel} · **发言人**：${analysis.speakerStats.length} 位 · **字幕**：${utterances.length} 条（${analysis.totalWords} 字/词）`
      : `> **Mode**: 100% Offline Summary · **Source**: ${platformLabel} · **Date**: ${dateStr} · **Duration**: ${durationLabel} · **Speakers**: ${analysis.speakerStats.length} · **Lines**: ${utterances.length} (${analysis.totalWords} words)`,
    "",
  );

  if (analysis.topics.length > 0) {
    lines.push(
      isZh
        ? `**高频主题词**：${analysis.topics.map((k) => `\`${k}\``).join(" · ")}`
        : `**Key Topics**: ${analysis.topics.map((k) => `\`${k}\``).join(" · ")}`,
      "",
    );
  }

  // Actions first when template is `actions`
  const renderActionsSection = () => {
    lines.push(isZh ? "## 行动项与待办清单" : "## Action Items & Owners", "");
    if (analysis.actions.length > 0) {
      for (const a of analysis.actions) {
        const due = a.deadline ? (isZh ? ` — *截止：${a.deadline}*` : ` — *Due: ${a.deadline}*`) : "";
        lines.push(`- [ ] **${a.speaker}** \`${formatRelativeTime(a.relativeSec)}\`: ${a.text}${due}`);
      }
    } else {
      lines.push(
        isZh
          ? "- 暂未识别到明确承诺词待办（可在字幕行点击 ✅ 手动标记）。"
          : "- No explicit commitment action items detected yet (click ✅ on any caption line to tag one).",
      );
    }
    lines.push("");
  };

  const renderDecisionsSection = () => {
    const title =
      templateId === "eng-standup"
        ? isZh
          ? "## 技术决策与同步结论"
          : "## Engineering Decisions"
        : isZh
          ? "## 已定决策"
          : "## Key Decisions";
    lines.push(title, "");
    if (analysis.decisions.length > 0) {
      for (const d of analysis.decisions) {
        lines.push(`- **${d.speaker}** \`${formatRelativeTime(d.relativeSec)}\`: ${d.text}`);
      }
    } else {
      lines.push(
        isZh
          ? "- 暂未识别到显式决策（可在关键字幕行点击 📌 标记）。"
          : "- No explicit decisions flagged yet (click 📌 on any line to mark a decision).",
      );
    }
    lines.push("");
  };

  const renderHighlightsSection = () => {
    const title =
      templateId === "sales-discovery"
        ? isZh
          ? "## 客户核心痛点与重点"
          : "## Client Pain Points & Highlights"
        : isZh
          ? "## 标星重点"
          : "## Highlights";
    lines.push(title, "");
    const items =
      analysis.highlights.length > 0
        ? analysis.highlights
        : utterances.slice(0, Math.min(3, utterances.length));
    for (const h of items) {
      lines.push(`- **${h.speaker}** \`${formatRelativeTime(h.relativeSec)}\`: ${h.text}`);
    }
    lines.push("");
  };

  const renderQuestionsSection = () => {
    const title =
      templateId === "eng-standup"
        ? isZh
          ? "## 阻塞点与待确认问题"
          : "## Blockers & Open Questions"
        : isZh
          ? "## 待解答问题"
          : "## Open Questions";
    lines.push(title, "");
    if (analysis.questions.length > 0) {
      for (const q of analysis.questions) {
        lines.push(`- **${q.speaker}** \`${formatRelativeTime(q.relativeSec)}\`: ${q.text}`);
      }
    } else {
      lines.push(isZh ? "- 暂无遗留未决问题。" : "- No unresolved questions detected.");
    }
    lines.push("");
  };

  if (templateId === "actions") {
    renderActionsSection();
    renderDecisionsSection();
    renderQuestionsSection();
  } else {
    renderHighlightsSection();
    renderDecisionsSection();
    renderActionsSection();
    renderQuestionsSection();
  }

  lines.push(...buildSpeakerShareMarkdown(analysis.speakerStats, isZh));
  return lines.join("\n").trim();
}

// ============================================================================
// 2. Optional BYOK Direct AI Provider Client (Zero Intermediary Server)
// ============================================================================
export function buildByokPrompt(
  meeting: MeetingRecord,
  utterances: readonly UtteranceRecord[],
  templateId: SummaryTemplateId,
  lang: UiLanguage,
  customPrompt?: string,
): { system: string; user: string } {
  const tplLabel = getTemplateLabel(templateId, lang);
  const langInstruction =
    templateId === "bilingual"
      ? "Write clear bilingual meeting notes with both English and Simplified Chinese sections."
      : lang === "zh-CN"
        ? "请使用简洁、专业、直接的简体中文输出 Markdown 会议纪要。"
        : "Write crisp, concise Markdown meeting notes in clear plain English.";

  const templateGuidance: Record<SummaryTemplateId, string> = {
    executive:
      "Include: 1) Executive Overview (2-3 bullets), 2) Key Decisions, 3) Action Items as `- [ ] **Owner**: task (due date if mentioned)`, 4) Open Questions.",
    actions:
      "Focus on a clear Markdown checklist `- [ ] **Owner**: concrete action (deadline)` grouped by owner, followed by blockers/dependencies.",
    "sales-discovery":
      "Include: 1) Customer Goals & Pain Points, 2) Requirements & Objections, 3) Agreed Next Steps (`- [ ]`), 4) Open Questions.",
    "eng-standup":
      "Include: 1) Completed & In-Progress Updates by Speaker, 2) Technical Decisions, 3) Blockers & Risks, 4) Action Items (`- [ ]`).",
    bilingual:
      "Provide an English section (Decisions, Action Items `- [ ]`, Questions) followed by a matching Simplified Chinese section.",
    "followup-email":
      "Draft a concise, polite, ready-to-send follow-up email with a clear Subject line, key decisions, and `- [ ]` next steps.",
  };

  const system = [
    "You are MuteJot's private meeting note assistant.",
    "Summarize ONLY facts explicitly present in the provided transcript. Never invent owners, metrics, or deadlines.",
    `Requested template: ${tplLabel}. ${templateGuidance[templateId]}`,
    langInstruction,
    customPrompt?.trim() ? `Additional user instruction: ${customPrompt.trim()}` : "",
  ]
    .filter(Boolean)
    .join(" ");

  // Format transcript concisely (cap at ~48,000 chars for safe context limits)
  const transcriptLines = utterances.map((u) => {
    const tagMarker = u.tag !== "none" ? ` [${u.tag.toUpperCase()}]` : "";
    return `[${formatRelativeTime(u.relativeSec)}] ${u.speaker}${tagMarker}: ${u.text}`;
  });
  let transcriptBody = transcriptLines.join("\n");
  if (transcriptBody.length > 48_000) {
    transcriptBody = transcriptBody.slice(0, 48_000) + "\n...[truncated for context limit]";
  }

  const user = [
    `Meeting Title: ${meeting.title}`,
    `Platform: ${meeting.platform}`,
    `Date: ${new Date(meeting.startedAt).toISOString().slice(0, 10)}`,
    `Participants: ${meeting.participants.join(", ") || "Unknown"}`,
    "",
    "Transcript:",
    transcriptBody,
  ].join("\n");

  return { system, user };
}

export type FetchLike = typeof fetch;

/**
 * Invokes the user-configured BYOK AI endpoint directly from the browser extension.
 * Never logs or leaks API keys. Requires caller to have checked/requested origin permission.
 */
export async function generateByokSummary(
  meeting: MeetingRecord,
  utterances: readonly UtteranceRecord[],
  settings: ByokSettings,
  lang: UiLanguage,
  fetchImpl: FetchLike = fetch,
): Promise<string> {
  const originPattern = extractOriginPattern(settings.baseUrl);
  if (!originPattern) {
    throw new Error(
      "Invalid endpoint URL: use https:// for cloud APIs or http://127.0.0.1 / http://localhost for local Ollama.",
    );
  }

  const base = settings.baseUrl.trim().replace(/\/+$/, "");
  const model = settings.model.trim();
  if (!model) {
    throw new Error("Model name is required for BYOK AI summary.");
  }

  const apiKey = settings.apiKey.trim();
  if (settings.provider !== "ollama" && !apiKey) {
    throw new Error("API key is required for the selected cloud AI provider.");
  }

  const { system, user } = buildByokPrompt(
    meeting,
    utterances,
    settings.templateId,
    lang,
    settings.customPrompt,
  );

  let endpoint = "";
  let headers: Record<string, string> = { "Content-Type": "application/json" };
  let body: Record<string, unknown> = {};

  if (settings.provider === "openai") {
    endpoint = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
    headers.Authorization = `Bearer ${apiKey}`;
    body = {
      model,
      temperature: 0.2,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    };
  } else if (settings.provider === "anthropic") {
    endpoint = base.endsWith("/messages") ? base : `${base}/messages`;
    headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
    headers["anthropic-dangerous-direct-browser-access"] = "true";
    body = {
      model,
      max_tokens: 2048,
      temperature: 0.2,
      system,
      messages: [{ role: "user", content: user }],
    };
  } else if (settings.provider === "gemini") {
    const safeModel = encodeURIComponent(model);
    endpoint = base.includes(":generateContent")
      ? base
      : `${base}/models/${safeModel}:generateContent`;
    headers["x-goog-api-key"] = apiKey;
    body = {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: user }] }],
      generationConfig: { temperature: 0.2 },
    };
  } else {
    // Local Ollama (`http://127.0.0.1:11434/api/chat`)
    endpoint = base.endsWith("/api/chat") ? base : `${base}/api/chat`;
    body = {
      model,
      stream: false,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    };
  }

  let res: Response;
  try {
    res = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90_000),
    });
  } catch (err) {
    const hint =
      settings.provider === "ollama"
        ? " (Make sure Ollama is running locally and OLLAMA_ORIGINS allows browser extensions.)"
        : "";
    throw new Error(
      `Network request to ${new URL(endpoint).origin} failed: ${err instanceof Error ? err.message : String(err)}${hint}`,
    );
  }

  if (!res.ok) {
    let errText = "";
    try {
      errText = (await res.text()).slice(0, 240);
    } catch {
      // ignore
    }
    // Scrub any accidental echo of API key
    if (apiKey && errText.includes(apiKey)) {
      errText = errText.replaceAll(apiKey, "[REDACTED]");
    }
    throw new Error(`Provider returned HTTP ${res.status}${errText ? `: ${errText}` : ""}`);
  }

  /* eslint-disable @typescript-eslint/no-explicit-any */
  const data: any = await res.json();
  let text = "";
  if (settings.provider === "openai") {
    text = data?.choices?.[0]?.message?.content ?? "";
  } else if (settings.provider === "anthropic") {
    const blocks = Array.isArray(data?.content) ? data.content : [];
    text = blocks
      .filter((b: any) => b?.type === "text" && typeof b?.text === "string")
      .map((b: any) => b.text)
      .join("\n");
  } else if (settings.provider === "gemini") {
    const parts = data?.candidates?.[0]?.content?.parts;
    if (Array.isArray(parts)) {
      text = parts.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("\n");
    }
  } else {
    text = data?.message?.content ?? "";
  }

  const trimmed = String(text || "").trim();
  if (!trimmed) {
    throw new Error("AI provider returned an empty summary response.");
  }
  return trimmed;
}
