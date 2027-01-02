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
import { safeSlice } from "../shared/dom-safe.js";
import { getPlatformLabel, getTemplateLabel } from "../shared/i18n.js";
import { extractOriginPattern } from "../shared/platform.js";
import {
  formatDuration,
  formatIsoDate,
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
  /(?:我负责|我来|我会|由[\u4E00-\u9FFF A-Za-z]{1,12}?(?:来|去)?(?:负责|牵头|跟进|完成|处理|整理|对接|确认|发送)|负责|跟进|发给|发送|确认并发送|安排|提交|更新|整理|推进|完成|排查|修复|部署上线|汇总|核对|确认一下|同步到|同步给|明天前|今天下班前|月底前|周[一二三四五六日天]前(?:完成|提交|发出|确认|给到|同步))/,
];

const DEADLINE_PATTERNS = [
  /\b(?:by\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|today|eod|eow|cob|end of day|end of week|next week|this week|\d{1,2}\/\d{1,2}|[a-z]{3,9}\s+\d{1,2})(?:\s+(?:morning|afternoon|evening|\d{1,2}\s*(?:am|pm)))?|tomorrow(?:\s+\d{1,2}\s*(?:am|pm))?|next week|this friday|eod|eow|cob|asap)\b/i,
  /(?:明天(?:上午|下午|晚上)?(?:\s*\d{1,2}\s*[点时])?\s*前?|今天(?:下班|晚上)?\s*前|本月底前|月底前|本周[一二三四五六日天](?:上午|下午|晚上)?前?|下周[一二三四五六日天](?:上午|下午|晚上)?前?|周[一二三四五六日天](?:上午|下午|晚上)?前|\d{1,2}\s*月\s*\d{1,2}\s*[日号]前?)/,
];

const ZH_OWNER_ASSIGN_RE =
  /由([\u4E00-\u9FFFA-Za-z][\u4E00-\u9FFFA-Za-z0-9]{0,11})(?:来|去)?(?:负责|牵头|跟进|完成|处理|整理|对接|确认|发送|输出)/;
const EN_OWNER_ASSIGN_RE =
  /\b(?:[Aa](?:ssigned|SSIGNED)\s+[Tt](?:o|O)\s+|[Oo](?:wner|WNER)(?::\s*|\s+))([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)|@([A-Za-z][A-Za-z0-9._-]{1,24})\b/;

const QUESTION_START_RE =
  /^(?:how|what|when|where|why|who|should we|could we|can we|do we|is there|are we|would it)\b/i;
const ZH_QUESTION_RE = /(?:是否|怎么|什么时候|能不能|会不会|有没有|吗[？?]?$|呢[？?]?$)/;

const EN_STOPWORDS = new Set([
  "the", "and", "for", "that", "this", "with", "from", "have", "will", "would", "could", "should",
  "about", "there", "their", "they", "them", "been", "were", "what", "when", "where", "which",
  "while", "into", "just", "also", "more", "some", "than", "then", "very", "your", "ours", "ourselves",
  "everyone", "today", "morning", "afternoon", "evening", "tomorrow", "yesterday", "hello", "thanks",
  "thank", "please", "yeah", "okay", "right", "like", "think", "going", "need", "make", "sure",
  "good", "great", "quick", "can", "are", "not", "but", "all", "our", "you", "let", "its", "has",
  "had", "was", "one", "two", "three", "out", "get", "see", "monday", "tuesday", "wednesday",
  "thursday", "friday", "saturday", "sunday", "week", "month", "year", "next", "last", "include",
  "finish", "update", "share", "send", "collect", "draft", "agreed", "decided", "ship", "check",
  "verify", "final", "short", "ready", "follow-up", "followup", "really", "actually", "still",
  "first", "after", "before", "every", "other", "those", "these", "love", "want", "using", "zero",
]);

const ZH_STOPWORDS = new Set([
  "我们", "大家", "今天", "明天", "昨天", "这个", "那个", "一个", "两个", "两位", "可以", "已经",
  "主要", "以及", "非常", "需要", "一下", "一些", "没有", "还是", "就是", "进行", "通过", "完全",
  "特别", "然后", "因为", "所以", "如果", "但是", "关于", "目前", "现在", "这里", "那里", "他们",
  "你们", "自己", "好的", "太好", "谢谢", "早上", "上午", "下午", "晚上", "直接", "完成", "负责",
  "确认", "发送", "安排", "整理", "同步", "跟进", "继续", "开始", "决定", "同意", "拍板", "不再",
  "额外", "最终", "最后", "正常", "均可", "本周", "下周", "周一", "周二", "周三", "周四", "周五",
  "周六", "周日", "是否", "怎么", "什么", "有没有", "能不能", "会不会", "问题", "事情", "工作",
]);

const ZH_SPLIT_FUNC_RE = /[的了在是和与把被将向对给从到为以及或并且也都就还再才先后来去要会能可不没很最更太这那个位条张份次些所有无]+/;

export interface ExtractedActionItem {
  speaker: string;
  text: string;
  deadline: string | null;
  relativeSec: number;
  /** True when explicitly tagged by the user as `action` (prioritized under section caps). */
  explicit?: boolean;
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
    if (m && m[0]) return m[0].replace(/\s+/g, " ").trim();
  }
  return null;
}

export function detectActionOwner(u: UtteranceRecord): string {
  const zh = ZH_OWNER_ASSIGN_RE.exec(u.text);
  if (zh && zh[1]) {
    const candidate = zh[1].trim();
    if (candidate && !/^(?:我|我们|大家|团队|各位)$/.test(candidate)) {
      return candidate;
    }
  }
  const en = EN_OWNER_ASSIGN_RE.exec(u.text);
  const enCandidate = (en?.[1] || en?.[2] || "").trim();
  if (enCandidate && !/^(?:me|us|everyone|team)$/i.test(enCandidate)) {
    return enCandidate;
  }
  return u.speaker;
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
  const displayCase = new Map<string, string>();

  const bump = (term: string, weight: number, preferredDisplay?: string) => {
    const key = term.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + weight);
    if (!displayCase.has(key) || (preferredDisplay && preferredDisplay !== key)) {
      displayCase.set(key, preferredDisplay || term);
    }
  };

  for (const u of utterances) {
    const weight = u.tag !== "none" || u.pinned ? 2 : 1;

    // English words / acronyms (>= 2 chars for uppercase acronyms like Q3/AI/CC, >= 3 chars otherwise)
    const enWords = u.text.match(/[A-Za-z][A-Za-z0-9.+-]{1,}/g) ?? [];
    for (const matched of enWords) {
      const raw = matched.replace(/[.-]+$/, "");
      if (raw.length < 2) continue;
      const low = raw.toLowerCase();
      const isAcronym = raw.length >= 2 && raw.length <= 6 && /^[A-Z0-9]+$/.test(raw);
      if (!isAcronym && low.length < 3) continue;
      if (EN_STOPWORDS.has(low)) continue;
      const pretty =
        isAcronym || /^[A-Z][a-z]+/.test(raw) && raw.length >= 4
          ? raw
          : low;
      bump(low, weight, isAcronym ? raw : pretty);
    }

    // Chinese meaningful phrases: split on function words first so bigrams never straddle particles
    const cjkSegments = u.text.match(/[\u4E00-\u9FFF]{2,}/g) ?? [];
    for (const seg of cjkSegments) {
      const chunks = seg.split(ZH_SPLIT_FUNC_RE).filter((c) => c.length >= 2);
      for (const chunk of chunks) {
        if (chunk.length <= 4) {
          if (!ZH_STOPWORDS.has(chunk)) {
            bump(chunk, weight + (chunk.length >= 3 ? 0.4 : 0), chunk);
          }
        } else {
          // Extract sliding 2-char and 3-char candidate terms inside long noun compounds
          for (let i = 0; i <= chunk.length - 2; i++) {
            const bi = chunk.slice(i, i + 2);
            if (!ZH_STOPWORDS.has(bi)) {
              bump(bi, weight * 0.8, bi);
            }
            if (i <= chunk.length - 3) {
              const tri = chunk.slice(i, i + 3);
              if (!ZH_STOPWORDS.has(tri)) {
                bump(tri, weight * 0.9, tri);
              }
            }
          }
        }
      }
    }
  }

  const ranked = Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);

  // Deduplicate overlapping CJK substrings (e.g. keep "私有化部署" over "私有")
  const selected: string[] = [];
  for (const [key] of ranked) {
    const label = displayCase.get(key) ?? key;
    if (selected.some((existing) => existing.includes(label) || label.includes(existing))) {
      continue;
    }
    selected.push(label);
    if (selected.length >= maxTopics) break;
  }

  return selected;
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
        speaker: detectActionOwner(u),
        text: u.text,
        deadline: detectDeadline(u.text),
        relativeSec: u.relativeSec,
        ...(u.tag === "action" ? { explicit: true } : {}),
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

const SUMMARY_CTRL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

function cleanInlineSummaryText(raw: string): string {
  return String(raw || "")
    .replace(SUMMARY_CTRL_RE, "")
    .replace(/[\r\n\u0085\u2028\u2029]+/g, " ")
    .trim();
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
    const safeSpeaker = cleanInlineSummaryText(s.speaker).replace(/\|/g, "/");
    lines.push(
      `| ${safeSpeaker} | ${s.utteranceCount} | ${s.wordCount} | ${s.sharePercent.toFixed(1)}% | ~${s.estimatedSeconds}s |`,
    );
  }
  lines.push("");
  return lines;
}

const MAX_SUMMARY_ITEMS_PER_SECTION = 40;

function capSummaryItems<T>(
  items: readonly T[],
  isExplicit?: (item: T) => boolean,
  maxItems = MAX_SUMMARY_ITEMS_PER_SECTION,
): { shown: T[]; omitted: number } {
  if (items.length <= maxItems) {
    return { shown: items.slice(), omitted: 0 };
  }
  if (!isExplicit) {
    return {
      shown: items.slice(0, maxItems),
      omitted: items.length - maxItems,
    };
  }
  const explicitItems: T[] = [];
  const heuristicItems: T[] = [];
  for (const item of items) {
    if (isExplicit(item)) explicitItems.push(item);
    else heuristicItems.push(item);
  }
  const shown =
    explicitItems.length >= maxItems
      ? explicitItems.slice(0, maxItems)
      : [...explicitItems, ...heuristicItems.slice(0, maxItems - explicitItems.length)];
  return {
    shown,
    omitted: items.length - shown.length,
  };
}

function formatOverflowBullet(omitted: number, isZh: boolean): string {
  return isZh
    ? `- *… 另有 ${omitted} 条匹配项（可在完整字幕中按标签筛选查看）*`
    : `- *… and ${omitted} more items (filter by tag in the full transcript to view all)*`;
}

function renderOfflineSummaryWithAnalysis(
  meeting: MeetingRecord,
  utterances: readonly UtteranceRecord[],
  templateId: Exclude<SummaryTemplateId, "bilingual">,
  lang: UiLanguage,
  analysis: OfflineAnalysis,
  safeTitle: string,
  dateStr: string,
  durationLabel: string,
): string {
  const isZh = lang === "zh-CN";
  const platformLabel = getPlatformLabel(meeting.platform, lang);
  const isExplicitDecision = (u: UtteranceRecord) => u.tag === "decision";
  const isExplicitAction = (a: ExtractedActionItem) => Boolean(a.explicit);
  const isExplicitQuestion = (u: UtteranceRecord) => u.tag === "question";

  // Follow-up email template
  if (templateId === "followup-email") {
    const lines: string[] = [];
    if (isZh) {
      lines.push(`# 邮件主题：${safeTitle} — 会后总结与下一步 (${dateStr})`, "");
      lines.push("各位好：", "");
      lines.push(
        `感谢今天参与「${safeTitle}」（${platformLabel}，时长约 ${durationLabel}，共 ${analysis.speakerStats.length} 位参会者）。以下是本次沟通的核心结论与待办安排：`,
        "",
      );
      if (analysis.decisions.length > 0) {
        lines.push("## 已确认决策");
        const { shown, omitted } = capSummaryItems(analysis.decisions, isExplicitDecision);
        for (const d of shown) {
          lines.push(`- **${cleanInlineSummaryText(d.speaker)}** (${formatRelativeTime(d.relativeSec)}): ${cleanInlineSummaryText(d.text)}`);
        }
        if (omitted > 0) lines.push(formatOverflowBullet(omitted, true));
        lines.push("");
      }
      lines.push("## 下一步行动项");
      if (analysis.actions.length > 0) {
        const { shown, omitted } = capSummaryItems(analysis.actions, isExplicitAction);
        for (const a of shown) {
          const due = a.deadline ? ` *(时间：${cleanInlineSummaryText(a.deadline)})*` : "";
          lines.push(`- [ ] **${cleanInlineSummaryText(a.speaker)}**: ${cleanInlineSummaryText(a.text)}${due}`);
        }
        if (omitted > 0) lines.push(formatOverflowBullet(omitted, true));
      } else {
        lines.push("- [ ] 本次沟通未检测到明确待办，如有遗漏请直接回复补充。");
      }
      lines.push("");
      if (analysis.questions.length > 0) {
        lines.push("## 待确认问题");
        const { shown, omitted } = capSummaryItems(analysis.questions, isExplicitQuestion);
        for (const q of shown) {
          lines.push(`- **${cleanInlineSummaryText(q.speaker)}**: ${cleanInlineSummaryText(q.text)}`);
        }
        if (omitted > 0) lines.push(formatOverflowBullet(omitted, true));
        lines.push("");
      }
      lines.push("如有任何需要补充或调整的地方，欢迎随时回复。", "", "祝好！");
    } else {
      lines.push(`# Subject: ${safeTitle} — Recap & Next Steps (${dateStr})`, "");
      lines.push("Hi everyone,", "");
      lines.push(
        `Thanks for joining **${safeTitle}** (${platformLabel}, ~${durationLabel}, ${analysis.speakerStats.length} speakers). Here is a quick recap of what we decided and our next steps:`,
        "",
      );
      if (analysis.decisions.length > 0) {
        lines.push("## Key Decisions");
        const { shown, omitted } = capSummaryItems(analysis.decisions, isExplicitDecision);
        for (const d of shown) {
          lines.push(`- **${cleanInlineSummaryText(d.speaker)}** (${formatRelativeTime(d.relativeSec)}): ${cleanInlineSummaryText(d.text)}`);
        }
        if (omitted > 0) lines.push(formatOverflowBullet(omitted, false));
        lines.push("");
      }
      lines.push("## Action Items");
      if (analysis.actions.length > 0) {
        const { shown, omitted } = capSummaryItems(analysis.actions, isExplicitAction);
        for (const a of shown) {
          const due = a.deadline ? ` *(Due: ${cleanInlineSummaryText(a.deadline)})*` : "";
          lines.push(`- [ ] **${cleanInlineSummaryText(a.speaker)}**: ${cleanInlineSummaryText(a.text)}${due}`);
        }
        if (omitted > 0) lines.push(formatOverflowBullet(omitted, false));
      } else {
        lines.push("- [ ] No explicit action items detected — reply if anything should be tracked.");
      }
      lines.push("");
      if (analysis.questions.length > 0) {
        lines.push("## Open Questions");
        const { shown, omitted } = capSummaryItems(analysis.questions, isExplicitQuestion);
        for (const q of shown) {
          lines.push(`- **${cleanInlineSummaryText(q.speaker)}**: ${cleanInlineSummaryText(q.text)}`);
        }
        if (omitted > 0) lines.push(formatOverflowBullet(omitted, false));
        lines.push("");
      }
      lines.push("Please reply if anything needs adjustment.", "", "Best regards,");
    }
    return lines.join("\n").trim();
  }

  // Standard structured templates (`executive`, `actions`, `sales-discovery`, `eng-standup`)
  const lines: string[] = [];
  const tplName = getTemplateLabel(templateId, lang);

  lines.push(`# ${safeTitle} — ${tplName}`, "");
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
      const { shown, omitted } = capSummaryItems(analysis.actions, isExplicitAction);
      for (const a of shown) {
        const due = a.deadline
          ? isZh
            ? ` — *截止：${cleanInlineSummaryText(a.deadline)}*`
            : ` — *Due: ${cleanInlineSummaryText(a.deadline)}*`
          : "";
        lines.push(`- [ ] **${cleanInlineSummaryText(a.speaker)}** \`${formatRelativeTime(a.relativeSec)}\`: ${cleanInlineSummaryText(a.text)}${due}`);
      }
      if (omitted > 0) lines.push(formatOverflowBullet(omitted, isZh));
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
      const { shown, omitted } = capSummaryItems(analysis.decisions, isExplicitDecision);
      for (const d of shown) {
        lines.push(`- **${cleanInlineSummaryText(d.speaker)}** \`${formatRelativeTime(d.relativeSec)}\`: ${cleanInlineSummaryText(d.text)}`);
      }
      if (omitted > 0) lines.push(formatOverflowBullet(omitted, isZh));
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
    const rawItems =
      analysis.highlights.length > 0
        ? analysis.highlights
        : utterances.slice(0, Math.min(3, utterances.length));
    const { shown, omitted } = capSummaryItems(rawItems);
    for (const h of shown) {
      lines.push(`- **${cleanInlineSummaryText(h.speaker)}** \`${formatRelativeTime(h.relativeSec)}\`: ${cleanInlineSummaryText(h.text)}`);
    }
    if (omitted > 0) lines.push(formatOverflowBullet(omitted, isZh));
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
      const { shown, omitted } = capSummaryItems(analysis.questions, isExplicitQuestion);
      for (const q of shown) {
        lines.push(`- **${cleanInlineSummaryText(q.speaker)}** \`${formatRelativeTime(q.relativeSec)}\`: ${cleanInlineSummaryText(q.text)}`);
      }
      if (omitted > 0) lines.push(formatOverflowBullet(omitted, isZh));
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
  const safeTitle = cleanInlineSummaryText(meeting.title || "Meeting Notes") || "Meeting Notes";

  if (utterances.length === 0) {
    return isZh
      ? `# ${safeTitle}\n\n> 暂无字幕内容。请在会议中开启 CC 字幕，或手动添加笔记后再生成纪要。`
      : `# ${safeTitle}\n\n> No transcript lines yet. Turn on CC captions during your call or add manual notes to generate a summary.`;
  }

  const analysis = analyzeMeetingOffline(utterances);
  const dateStr = formatIsoDate(meeting.startedAt);
  const maxRelSec = utterances.reduce(
    (m, u) => (Number.isFinite(u.relativeSec) ? Math.max(m, u.relativeSec) : m),
    0,
  );
  const durationLabel = formatDuration(meeting.startedAt, meeting.endedAt, maxRelSec);

  // Bilingual template reuses the single offline analysis for both EN and ZH sections
  if (templateId === "bilingual") {
    const enPart = renderOfflineSummaryWithAnalysis(
      meeting,
      utterances,
      "executive",
      "en",
      analysis,
      safeTitle,
      dateStr,
      durationLabel,
    );
    const zhPart = renderOfflineSummaryWithAnalysis(
      meeting,
      utterances,
      "executive",
      "zh-CN",
      analysis,
      safeTitle,
      dateStr,
      durationLabel,
    );
    return `${enPart}\n\n---\n\n${zhPart}`;
  }

  return renderOfflineSummaryWithAnalysis(
    meeting,
    utterances,
    templateId,
    lang,
    analysis,
    safeTitle,
    dateStr,
    durationLabel,
  );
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
    transcriptBody = safeSlice(transcriptBody, 48_000) + "\n...[truncated for context limit]";
  }

  const user = [
    `Meeting Title: ${meeting.title}`,
    `Platform: ${meeting.platform}`,
    `Date: ${formatIsoDate(meeting.startedAt)}`,
    `Participants: ${meeting.participants.join(", ") || "Unknown"}`,
    "",
    "Transcript:",
    transcriptBody,
  ].join("\n");

  return { system, user };
}

export type FetchLike = typeof fetch;

export interface ByokRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * Redacts the configured API key (full key, URL-encoded key, prefix/suffix fragments)
 * as well as common API credential formats from any error message before surfacing to UI.
 */
export function redactSecrets(rawMessage: string, apiKey = ""): string {
  let msg = String(rawMessage || "");
  const trimmed = apiKey.trim();
  if (trimmed) {
    msg = msg.replaceAll(trimmed, "[REDACTED]");
    try {
      const encoded = encodeURIComponent(trimmed);
      if (encoded && encoded !== trimmed) {
        msg = msg.replaceAll(encoded, "[REDACTED]");
      }
    } catch {
      // ignore
    }
    // Redact leaked prefix/suffix fragments (e.g. "sk-proj-1234...5678")
    if (trimmed.length >= 10) {
      const prefix = trimmed.slice(0, Math.min(8, Math.floor(trimmed.length / 2)));
      const suffix = trimmed.slice(-Math.min(6, Math.floor(trimmed.length / 2)));
      if (prefix.length >= 6) msg = msg.replaceAll(prefix, "[REDACTED]");
      if (suffix.length >= 5) msg = msg.replaceAll(suffix, "[REDACTED]");
    }
  }
  msg = msg
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9._-]{6,}\b/g, "[REDACTED]")
    .replace(/\bAIza[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{6,}=*/gi, "$1[REDACTED]")
    .replace(/((?:x-api-key|x-goog-api-key|api[_-]?key)\s*[:=]\s*)\S+/gi, "$1[REDACTED]")
    .replace(/([?&](?:key|api_key|apikey|token)=)[^&\s]+/gi, "$1[REDACTED]");
  return msg;
}

interface ManagedAbortSignal {
  signal: AbortSignal;
  isTimedOut: () => boolean;
  cleanup: () => void;
}

function createManagedAbortSignal(
  timeoutMs: number,
  userSignal?: AbortSignal,
): ManagedAbortSignal {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`));
  }, timeoutMs);

  const onUserAbort = () => {
    controller.abort(userSignal?.reason);
  };

  if (userSignal) {
    if (userSignal.aborted) {
      onUserAbort();
    } else {
      userSignal.addEventListener("abort", onUserAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      userSignal?.removeEventListener("abort", onUserAbort);
    },
  };
}

function buildProviderRequest(
  settings: ByokSettings,
  system: string,
  user: string,
  maxTokens = 2048,
): { endpoint: string; headers: Record<string, string>; body: Record<string, unknown>; apiKey: string } {
  const originPattern = extractOriginPattern(settings.baseUrl);
  if (!originPattern) {
    throw new Error(
      "Invalid endpoint URL: use https:// for cloud APIs or http://127.0.0.1 / http://localhost for local Ollama.",
    );
  }

  const parsedUrl = new URL(settings.baseUrl.trim());
  const basePath = parsedUrl.pathname.replace(/\/+$/, "");
  const model = settings.model.trim();
  if (!model) {
    throw new Error("Model name is required for BYOK AI summary.");
  }

  const apiKey = settings.apiKey.trim();
  if (settings.provider !== "ollama" && !apiKey) {
    throw new Error("API key is required for the selected cloud AI provider.");
  }

  let endpoint = "";
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  let body: Record<string, unknown> = {};

  if (settings.provider === "openai") {
    parsedUrl.pathname = basePath.endsWith("/chat/completions")
      ? basePath
      : `${basePath}/chat/completions`;
    endpoint = parsedUrl.toString();
    headers.Authorization = `Bearer ${apiKey}`;
    body = {
      model,
      temperature: 0.2,
      max_tokens: maxTokens,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    };
  } else if (settings.provider === "anthropic") {
    parsedUrl.pathname = basePath.endsWith("/messages") ? basePath : `${basePath}/messages`;
    endpoint = parsedUrl.toString();
    headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
    headers["anthropic-dangerous-direct-browser-access"] = "true";
    body = {
      model,
      max_tokens: maxTokens,
      temperature: 0.2,
      system,
      messages: [{ role: "user", content: user }],
    };
  } else if (settings.provider === "gemini") {
    const normalizedGeminiModel = model.replace(/^models\//i, "").trim();
    if (!normalizedGeminiModel) {
      throw new Error("Model name is required for BYOK AI summary.");
    }
    const safeModel = encodeURIComponent(normalizedGeminiModel);
    if (!basePath.includes(":generateContent")) {
      parsedUrl.pathname = basePath.endsWith("/models")
        ? `${basePath}/${safeModel}:generateContent`
        : `${basePath}/models/${safeModel}:generateContent`;
    } else {
      parsedUrl.pathname = basePath;
    }
    endpoint = parsedUrl.toString();
    headers["x-goog-api-key"] = apiKey;
    body = {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: user }] }],
      generationConfig: { temperature: 0.2, maxOutputTokens: maxTokens },
    };
  } else {
    // Local Ollama (`http://127.0.0.1:11434/api/chat`)
    if (basePath.endsWith("/api/chat")) {
      parsedUrl.pathname = basePath;
    } else if (basePath.endsWith("/api")) {
      parsedUrl.pathname = `${basePath}/chat`;
    } else {
      parsedUrl.pathname = `${basePath}/api/chat`;
    }
    endpoint = parsedUrl.toString();
    body = {
      model,
      stream: false,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    };
  }

  return { endpoint, headers, body, apiKey };
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function extractTextFromProviderJson(provider: ByokSettings["provider"], data: any): string {
  if (!data || typeof data !== "object") return "";
  if (provider === "openai") {
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((part: any) => {
          if (typeof part === "string") return part;
          if (
            part &&
            typeof part === "object" &&
            typeof part.text === "string" &&
            (part.type === undefined || part.type === "text" || part.type === "output_text")
          ) {
            return part.text;
          }
          return "";
        })
        .filter(Boolean)
        .join("\n");
    }
    return "";
  }
  if (provider === "anthropic") {
    const blocks = Array.isArray(data?.content) ? data.content : [];
    return blocks
      .filter((b: any) => b?.type === "text" && typeof b?.text === "string")
      .map((b: any) => b.text)
      .filter(Boolean)
      .join("\n");
  }
  if (provider === "gemini") {
    const parts = data?.candidates?.[0]?.content?.parts;
    if (Array.isArray(parts)) {
      return parts
        .filter((p: any) => p?.thought !== true && typeof p?.text === "string")
        .map((p: any) => p.text)
        .filter(Boolean)
        .join("\n");
    }
    return "";
  }
  return typeof data?.message?.content === "string" ? data.message.content : "";
}

async function invokeProviderRequest(
  settings: ByokSettings,
  system: string,
  user: string,
  fetchImpl: FetchLike,
  options: ByokRequestOptions & { maxTokens?: number } = {},
): Promise<string> {
  if (options.signal?.aborted) {
    const abortErr = new Error("Request cancelled by user");
    abortErr.name = "AbortError";
    throw abortErr;
  }
  const { endpoint, headers, body, apiKey } = buildProviderRequest(
    settings,
    system,
    user,
    options.maxTokens ?? 2048,
  );
  const timeoutMs = options.timeoutMs ?? 90_000;
  const managed = createManagedAbortSignal(timeoutMs, options.signal);

  let res: Response;
  let rawText = "";
  try {
    try {
      res = await fetchImpl(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: managed.signal,
      });
    } catch (err) {
      if (options.signal?.aborted) {
        const abortErr = new Error("Request cancelled by user");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      if (managed.isTimedOut()) {
        throw new Error(
          `Request to ${new URL(endpoint).origin} timed out after ${Math.round(timeoutMs / 1000)}s`,
        );
      }
      const hint =
        settings.provider === "ollama"
          ? " (Make sure Ollama is running locally and OLLAMA_ORIGINS allows browser extensions.)"
          : "";
      const safeErr = redactSecrets(err instanceof Error ? err.message : String(err), apiKey);
      throw new Error(`Network request to ${new URL(endpoint).origin} failed: ${safeErr}${hint}`);
    }

    try {
      rawText = await res.text();
    } catch (err) {
      if (options.signal?.aborted) {
        const abortErr = new Error("Request cancelled by user");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      if (managed.isTimedOut()) {
        throw new Error(
          `Request to ${new URL(endpoint).origin} timed out after ${Math.round(timeoutMs / 1000)}s`,
        );
      }
      const safeErr = redactSecrets(err instanceof Error ? err.message : String(err), apiKey);
      throw new Error(`Failed to read response from ${new URL(endpoint).origin}: ${safeErr}`);
    }
  } finally {
    managed.cleanup();
  }

  if (!res.ok) {
    const safeSnippet = safeSlice(redactSecrets(rawText.slice(0, 4096), apiKey), 240);
    throw new Error(`Provider returned HTTP ${res.status}${safeSnippet ? `: ${safeSnippet}` : ""}`);
  }

  let data: any;
  try {
    data = rawText.trim() ? JSON.parse(rawText) : null;
  } catch {
    const safePreview = safeSlice(redactSecrets(rawText.slice(0, 4096), apiKey), 120);
    throw new Error(
      `AI provider returned invalid JSON response${safePreview ? `: ${safePreview}` : ""}`,
    );
  }

  if (data && typeof data === "object" && data.error) {
    const errMsg =
      typeof data.error === "string"
        ? data.error
        : typeof data.error?.message === "string"
          ? data.error.message
          : JSON.stringify(data.error);
    throw new Error(`Provider error: ${safeSlice(redactSecrets(errMsg.slice(0, 4096), apiKey), 240)}`);
  }

  const trimmed = extractTextFromProviderJson(settings.provider, data).trim();
  if (!trimmed) {
    throw new Error("AI provider returned an empty summary response.");
  }
  return trimmed;
}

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
  options: ByokRequestOptions = {},
): Promise<string> {
  const { system, user } = buildByokPrompt(
    meeting,
    utterances,
    settings.templateId,
    lang,
    settings.customPrompt,
  );
  return invokeProviderRequest(settings, system, user, fetchImpl, {
    timeoutMs: options.timeoutMs ?? 90_000,
    signal: options.signal,
    maxTokens: 2048,
  });
}

/**
 * Verifies a BYOK endpoint + credentials using a minimal 1-line handshake request.
 * Caller MUST request origin permission synchronously inside the click gesture before awaiting.
 */
export async function testByokConnection(
  settings: ByokSettings,
  fetchImpl: FetchLike = fetch,
  options: ByokRequestOptions = {},
): Promise<string> {
  return invokeProviderRequest(
    settings,
    "Reply with OK only.",
    "Connectivity check. Reply with OK.",
    fetchImpl,
    {
      timeoutMs: options.timeoutMs ?? 20_000,
      signal: options.signal,
      maxTokens: 16,
    },
  );
}
