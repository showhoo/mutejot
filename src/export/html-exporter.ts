/**
 * Self-Contained Interactive HTML & A4 Print-to-PDF Exporter (`src/export/html-exporter.ts`).
 *
 * - Zero external scripts, zero CDN fonts, zero network requests.
 * - Strict `escapeHtml()` on every meeting title, speaker, caption, and summary line.
 * - Client filter script uses ONLY `addEventListener`, `classList.toggle`, and `textContent`
 *   (zero `innerHTML`, zero inline event handlers, zero `eval`).
 * - Includes speaker filter, tag filter, keyword search, light/dark toggle, and A4 `@media print` CSS.
 */
import { analyzeMeetingOffline } from "../ai/summarizer.js";
import { escapeHtml } from "../shared/dom-safe.js";
import { getPlatformLabel, getTagIcon, getTagLabel } from "../shared/i18n.js";
import {
  formatDuration,
  formatIsoDate,
  formatRelativeTime,
  type MeetingRecord,
  type SummaryRecord,
  type UiLanguage,
  type UtteranceRecord,
} from "../shared/types.js";

export interface HtmlExportInput {
  meeting: MeetingRecord;
  utterances: readonly UtteranceRecord[];
  summary?: SummaryRecord | null;
  lang?: UiLanguage;
}

const HTML_UNSAFE_CTRL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

function escSafe(raw: string): string {
  return escapeHtml(String(raw || "").replace(HTML_UNSAFE_CTRL_RE, ""));
}

function renderInlineSafeHtml(text: string): string {
  const clean = String(text || "").replace(HTML_UNSAFE_CTRL_RE, "");
  const tokenRe = /(\*\*[^*]+\*\*|\*(?!\s)[^*]+(?<!\s)\*|`[^`]+`)/g;
  let out = "";
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(clean)) !== null) {
    if (match.index > lastIdx) {
      out += escapeHtml(clean.slice(lastIdx, match.index));
    }
    const tok = match[0];
    if (tok.startsWith("**") && tok.endsWith("**")) {
      out += `<strong>${escapeHtml(tok.slice(2, -2))}</strong>`;
    } else if (tok.startsWith("*") && tok.endsWith("*")) {
      out += `<em>${escapeHtml(tok.slice(1, -1))}</em>`;
    } else if (tok.startsWith("`") && tok.endsWith("`")) {
      out += `<code>${escapeHtml(tok.slice(1, -1))}</code>`;
    }
    lastIdx = match.index + tok.length;
  }
  if (lastIdx < clean.length) {
    out += escapeHtml(clean.slice(lastIdx));
  }
  return out;
}

function renderSummaryLinesHtml(markdown: string): string {
  const lines = String(markdown || "").split(/\r?\n/);
  const parts: string[] = [];
  let listTag: "ul" | "ol" | null = null;

  const closeList = () => {
    if (listTag) {
      parts.push(`</${listTag}>`);
      listTag = null;
    }
  };

  let i = 0;
  while (i < lines.length) {
    const trimmed = (lines[i] ?? "").trim();
    if (!trimmed) {
      closeList();
      i++;
      continue;
    }
    if (/^(?:-{3,}|\*{3,})$/.test(trimmed)) {
      closeList();
      parts.push("<hr>");
      i++;
      continue;
    }
    const hMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (hMatch) {
      closeList();
      const lvl = Math.min(4, hMatch[1]!.length + 1);
      parts.push(`<h${lvl}>${renderInlineSafeHtml(hMatch[2]!)}</h${lvl}>`);
      i++;
      continue;
    }
    // Render Markdown table cleanly
    if (
      trimmed.startsWith("|") &&
      i + 1 < lines.length &&
      /^\|[\s:|-]+\|?$/.test((lines[i + 1] ?? "").trim())
    ) {
      closeList();
      const headerCells = trimmed
        .split("|")
        .map((c) => c.trim())
        .filter((c, idx, arr) => !(idx === 0 && !c) && !(idx === arr.length - 1 && !c));
      parts.push('<div class="table-wrap"><table><thead><tr>' + headerCells.map((h) => `<th>${escSafe(h)}</th>`).join("") + "</tr></thead><tbody>");
      i += 2;
      while (i < lines.length && (lines[i] ?? "").trim().startsWith("|")) {
        const rowCells = (lines[i] ?? "")
          .trim()
          .split("|")
          .map((c) => c.trim())
          .filter((c, idx, arr) => !(idx === 0 && !c) && !(idx === arr.length - 1 && !c));
        parts.push("<tr>" + rowCells.map((rc) => `<td>${renderInlineSafeHtml(rc)}</td>`).join("") + "</tr>");
        i++;
      }
      parts.push("</tbody></table></div>");
      continue;
    }
    if (/^\d+\.\s+/.test(trimmed)) {
      if (listTag !== "ol") {
        closeList();
        parts.push("<ol>");
        listTag = "ol";
      }
      const itemText = trimmed.replace(/^\d+\.\s+/, "");
      parts.push(`<li>${renderInlineSafeHtml(itemText)}</li>`);
      i++;
      continue;
    }
    if (/^[-*]\s+/.test(trimmed)) {
      if (listTag !== "ul") {
        closeList();
        parts.push("<ul>");
        listTag = "ul";
      }
      const itemText = trimmed
        .replace(/^[-*]\s+\[\s\]\s+/, "☐ ")
        .replace(/^[-*]\s+\[[xX]\]\s+/, "☑ ")
        .replace(/^[-*]\s+/, "");
      parts.push(`<li>${renderInlineSafeHtml(itemText)}</li>`);
      i++;
      continue;
    }
    if (trimmed.startsWith(">")) {
      closeList();
      parts.push(`<blockquote>${renderInlineSafeHtml(trimmed.replace(/^>\s*/, ""))}</blockquote>`);
      i++;
      continue;
    }
    closeList();
    parts.push(`<p>${renderInlineSafeHtml(trimmed)}</p>`);
    i++;
  }
  closeList();
  return parts.join("\n");
}

export function exportInteractiveHtml(input: HtmlExportInput): string {
  const { meeting, utterances, summary } = input;
  const lang: UiLanguage = input.lang ?? meeting.language;
  const isZh = lang === "zh-CN";
  const analysis = analyzeMeetingOffline(utterances);
  const dateLabel = formatIsoDate(meeting.startedAt);
  const maxRelSec = utterances.reduce(
    (m, u) => (Number.isFinite(u.relativeSec) ? Math.max(m, u.relativeSec) : m),
    0,
  );
  const durationLabel = formatDuration(meeting.startedAt, meeting.endedAt, maxRelSec);
  const platformLabel = getPlatformLabel(meeting.platform, lang);
  const speakerMap = new Map<string, string>();
  for (const u of utterances) {
    const clean = String(u.speaker || "").trim();
    const key = clean.toLowerCase();
    if (key && !speakerMap.has(key)) speakerMap.set(key, clean);
  }
  const speakers = Array.from(speakerMap.values());

  const speakerOptionsHtml = speakers
    .map((s) => `<option value="${escSafe(s.toLowerCase())}">${escSafe(s)}</option>`)
    .join("");

  const speakerRowsHtml = analysis.speakerStats
    .map(
      (s) =>
        `<tr><td>${escSafe(s.speaker)}</td><td class="num">${s.utteranceCount}</td><td class="num">${s.wordCount}</td><td class="num">${s.sharePercent.toFixed(1)}%</td></tr>`,
    )
    .join("");

  const utteranceCardsHtml = utterances
    .map((u) => {
      const ts = formatRelativeTime(u.relativeSec);
      const badgeHtml =
        u.tag !== "none"
          ? `<span class="tag tag-${escSafe(u.tag)}">${escSafe(getTagIcon(u.tag))} ${escSafe(getTagLabel(u.tag, lang))}</span>`
          : "";
      const cleanSpeaker = String(u.speaker || "").replace(HTML_UNSAFE_CTRL_RE, "").trim();
      const cleanText = String(u.text || "").replace(HTML_UNSAFE_CTRL_RE, "");
      const searchBlob = `${cleanSpeaker} ${cleanText}`.toLowerCase();
      return [
        `<article class="utt-card" data-speaker="${escSafe(cleanSpeaker.toLowerCase())}" data-tag="${escSafe(u.tag)}" data-search="${escSafe(searchBlob)}">`,
        `  <div class="utt-meta"><span class="ts">${escSafe(ts)}</span><strong class="spk">${escSafe(cleanSpeaker)}</strong>${badgeHtml}</div>`,
        `  <p class="utt-text">${escSafe(cleanText)}</p>`,
        `</article>`,
      ].join("\n");
    })
    .join("\n");

  const summaryHtml = summary?.markdown?.trim()
    ? `<section class="panel summary-panel"><h2>${isZh ? "会议纪要" : "Meeting Summary"}</h2><div class="summary-body">${renderSummaryLinesHtml(summary.markdown)}</div></section>`
    : "";

  const speakerTableHtml =
    analysis.speakerStats.length > 0
      ? [
          `<section class="panel"><h2>${isZh ? "发言占比统计" : "Speaker Breakdown"}</h2>`,
          `<div class="table-wrap"><table><thead><tr><th>${isZh ? "发言人" : "Speaker"}</th><th class="num">${isZh ? "轮次" : "Turns"}</th><th class="num">${isZh ? "字/词数" : "Words"}</th><th class="num">${isZh ? "占比" : "Share"}</th></tr></thead>`,
          `<tbody>${speakerRowsHtml}</tbody></table></div></section>`,
        ].join("")
      : "";

  // Client filter script strictly avoids innerHTML, eval, and inline event attributes
  const filterScript = [
    "(function(){",
    "  var qEl = document.getElementById('mj-search');",
    "  var spkEl = document.getElementById('mj-speaker');",
    "  var tagEl = document.getElementById('mj-tag');",
    "  var themeBtn = document.getElementById('mj-theme');",
    "  var printBtn = document.getElementById('mj-print');",
    "  var countEl = document.getElementById('mj-visible-count');",
    "  var cards = Array.prototype.slice.call(document.querySelectorAll('.utt-card'));",
    "  function applyFilter(){",
    "    var q = (qEl ? qEl.value : '').trim().toLowerCase();",
    "    var spk = spkEl ? spkEl.value : '';",
    "    var tag = tagEl ? tagEl.value : '';",
    "    var visible = 0;",
    "    for (var i = 0; i < cards.length; i++) {",
    "      var c = cards[i];",
    "      var okSpk = !spk || (c.getAttribute('data-speaker') === spk);",
    "      var okTag = !tag || (c.getAttribute('data-tag') === tag);",
    "      var okQ = !q || (c.getAttribute('data-search') || '').indexOf(q) !== -1;",
    "      var show = okSpk && okTag && okQ;",
    "      c.hidden = !show;",
    "      if (show) visible++;",
    "    }",
    "    if (countEl) countEl.textContent = String(visible) + ' / ' + String(cards.length);",
    "  }",
    "  if (qEl) qEl.addEventListener('input', applyFilter);",
    "  if (spkEl) spkEl.addEventListener('change', applyFilter);",
    "  if (tagEl) tagEl.addEventListener('change', applyFilter);",
    "  if (themeBtn) themeBtn.addEventListener('click', function(){",
    "    var root = document.documentElement;",
    "    var cur = root.getAttribute('data-theme');",
    "    if (!cur) {",
    "      cur = (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';",
    "    }",
    "    var next = cur === 'dark' ? 'light' : 'dark';",
    "    root.setAttribute('data-theme', next);",
    "    var meta = document.querySelector('meta[name=\"color-scheme\"]');",
    "    if (meta) meta.setAttribute('content', next);",
    "  });",
    "  if (printBtn) printBtn.addEventListener('click', function(){ window.print(); });",
    "  window.addEventListener('beforeprint', function(){",
    "    for (var i = 0; i < cards.length; i++) cards[i].hidden = false;",
    "  });",
    "  window.addEventListener('afterprint', applyFilter);",
    "  applyFilter();",
    "})();",
  ].join("\n");

  const safeTitle = escSafe(meeting.title || "MuteJot Meeting Notes");
  const brandFooter = isZh
    ? "由 默记 MuteJot 纯本地离线生成 · 零云端上传"
    : "Generated 100% locally with MuteJot · Zero Cloud Uploads";

  return `<!DOCTYPE html>
<html lang="${isZh ? "zh-CN" : "en"}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>${safeTitle} — MuteJot</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f8fafc; --surface: #ffffff; --text: #0f172a; --muted: #475569;
      --border: #e2e8f0; --accent: #0d9488; --soft: #f0fdfa;
    }
    @media (prefers-color-scheme: dark) {
      :root:not([data-theme="light"]) {
        --bg: #0b1222; --surface: #111c33; --text: #f1f5f9; --muted: #94a3b8;
        --border: #1e293b; --accent: #14b8a6; --soft: rgba(20,184,166,0.14);
      }
    }
    :root[data-theme="dark"] {
      color-scheme: dark;
      --bg: #0b1222; --surface: #111c33; --text: #f1f5f9; --muted: #94a3b8;
      --border: #1e293b; --accent: #14b8a6; --soft: rgba(20,184,166,0.14);
    }
    :root[data-theme="light"] { color-scheme: light; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; background: var(--bg); color: var(--text); line-height: 1.55; }
    .wrap { max-width: 960px; margin: 0 auto; padding: 24px 18px 48px; }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 18px; }
    header > div:first-child { min-width: 0; flex: 1 1 280px; }
    h1 { margin: 0 0 6px; font-size: 24px; line-height: 1.25; overflow-wrap: anywhere; word-break: break-word; }
    .meta { color: var(--muted); font-size: 13px; overflow-wrap: anywhere; }
    .header-actions { display: flex; gap: 8px; flex-shrink: 0; }
    button, input, select { font: inherit; border-radius: 8px; border: 1px solid var(--border); background: var(--surface); color: var(--text); padding: 7px 11px; max-width: 100%; }
    :where(button, input, select):focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    button { cursor: pointer; font-weight: 600; }
    button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    .panel { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 16px 18px; margin-bottom: 16px; min-width: 0; }
    .panel h2 { margin: 0 0 12px; font-size: 16px; }
    .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 12px; }
    .toolbar input { flex: 1 1 220px; min-width: 0; }
    .toolbar select { max-width: 240px; }
    .count { font-size: 12px; color: var(--muted); margin-left: auto; }
    .table-wrap { width: 100%; overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { padding: 8px 10px; border-bottom: 1px solid var(--border); text-align: left; overflow-wrap: anywhere; word-break: break-word; }
    th.num, td.num { text-align: right; white-space: nowrap; }
    .utt-card { padding: 10px 12px; border: 1px solid var(--border); border-radius: 10px; margin-bottom: 8px; page-break-inside: avoid; min-width: 0; }
    .utt-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 4px; font-size: 12px; min-width: 0; }
    .spk { overflow-wrap: anywhere; word-break: break-word; min-width: 0; }
    .ts { font-family: ui-monospace, Consolas, monospace; color: var(--muted); background: var(--soft); padding: 1px 6px; border-radius: 4px; flex-shrink: 0; }
    .utt-text { margin: 0; font-size: 14px; overflow-wrap: anywhere; word-break: break-word; }
    .tag { font-size: 11px; font-weight: 600; padding: 2px 7px; border-radius: 999px; border: 1px solid var(--border); }
    .tag-highlight { background: rgba(245,158,11,0.16); border-color: #f59e0b; }
    .tag-action { background: rgba(16,185,129,0.16); border-color: #10b981; }
    .tag-decision { background: rgba(14,165,233,0.16); border-color: #0ea5e9; }
    .tag-question { background: rgba(139,92,246,0.16); border-color: #8b5cf6; }
    .summary-body { overflow-wrap: anywhere; word-break: break-word; min-width: 0; }
    .summary-body blockquote { margin: 0 0 10px; padding: 8px 12px; border-left: 3px solid var(--accent); background: var(--soft); border-radius: 0 6px 6px 0; font-size: 13px; }
    .summary-body code { font-family: ui-monospace, Consolas, monospace; font-size: 12px; background: var(--soft); padding: 1px 5px; border-radius: 4px; overflow-wrap: anywhere; word-break: break-word; }
    .summary-body hr { border: 0; border-top: 1px solid var(--border); margin: 14px 0; }
    footer { text-align: center; color: var(--muted); font-size: 12px; margin-top: 24px; }
    @media print {
      @page { size: A4; margin: 16mm; }
      :root, :root[data-theme="dark"], :root[data-theme="light"] {
        color-scheme: light;
        --bg: #ffffff; --surface: #ffffff; --text: #0f172a; --muted: #475569;
        --border: #cbd5e1; --accent: #0f766e; --soft: #f1f5f9;
      }
      body { background: #fff; color: #0f172a; }
      .header-actions, .toolbar { display: none !important; }
      .panel { background: #fff; border-color: #cbd5e1; box-shadow: none; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>${safeTitle}</h1>
        <div class="meta">${escapeHtml(platformLabel)} · ${escapeHtml(dateLabel)} · ${escapeHtml(durationLabel)} · ${utterances.length} ${isZh ? "条字幕" : "lines"} · ${analysis.totalWords} ${isZh ? "字/词" : "words"}</div>
      </div>
      <div class="header-actions">
        <button id="mj-theme" type="button">${isZh ? "浅/深色" : "Theme"}</button>
        <button id="mj-print" class="primary" type="button">${isZh ? "打印 / 存 PDF" : "Print / Save PDF"}</button>
      </div>
    </header>
    ${summaryHtml}
    ${speakerTableHtml}
    <section class="panel">
      <h2>${isZh ? "完整逐字稿" : "Transcript"}</h2>
      <div class="toolbar">
        <input id="mj-search" type="search" aria-label="${isZh ? "按关键词筛选字幕" : "Search captions"}" placeholder="${isZh ? "搜索字幕关键词..." : "Search captions..."}">
        <select id="mj-speaker" aria-label="${isZh ? "按发言人筛选字幕" : "Filter by speaker"}">
          <option value="">${isZh ? "全部发言人" : "All Speakers"}</option>
          ${speakerOptionsHtml}
        </select>
        <select id="mj-tag" aria-label="${isZh ? "按标签筛选字幕" : "Filter by tag"}">
          <option value="">${isZh ? "全部标签" : "All Tags"}</option>
          <option value="highlight">${escapeHtml(getTagLabel("highlight", lang))}</option>
          <option value="action">${escapeHtml(getTagLabel("action", lang))}</option>
          <option value="decision">${escapeHtml(getTagLabel("decision", lang))}</option>
          <option value="question">${escapeHtml(getTagLabel("question", lang))}</option>
        </select>
        <span id="mj-visible-count" class="count"></span>
      </div>
      <div class="utt-list">
        ${utteranceCardsHtml || `<p class="meta">${isZh ? "暂无字幕记录。" : "No captions recorded."}</p>`}
      </div>
    </section>
    <footer>${escapeHtml(brandFooter)}</footer>
  </div>
  <script>${filterScript}</script>
</body>
</html>
`;
}
