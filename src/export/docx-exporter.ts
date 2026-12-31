/**
 * Pure-TypeScript Zero-Dependency ECMA-376 OOXML Word (`.docx`) Generator (`src/export/docx-exporter.ts`).
 *
 * - Generates valid Word documents with Summary, Speaker Share OOXML Table, and Full Timestamped Transcript.
 * - Strict XML 1.0 escaping (`escapeXml()`) stripping C0 control chars & unpaired UTF-16 surrogates
 *   while preserving valid emojis and CJK characters.
 * - Compatible with Microsoft Word, LibreOffice Writer, WPS Office, Google Docs, and Feishu.
 */
import { analyzeMeetingOffline } from "../ai/summarizer.js";
import { escapeXml } from "../shared/dom-safe.js";
import { getPlatformLabel, getTagLabel } from "../shared/i18n.js";
import {
  formatDuration,
  formatIsoDate,
  formatRelativeTime,
  type MeetingRecord,
  type SpeakerStat,
  type SummaryRecord,
  type UiLanguage,
  type UtteranceRecord,
} from "../shared/types.js";
import { buildZip, type ZipEntryInput } from "./zip-writer.js";

export interface BuildMeetingDocxInput {
  meeting: MeetingRecord;
  utterances: readonly UtteranceRecord[];
  summary?: SummaryRecord | null;
  lang?: UiLanguage;
}

function buildContentTypesXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '  <Default Extension="xml" ContentType="application/xml"/>',
    '  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>',
    '  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>',
    "</Types>",
  ].join("\n");
}

function buildRootRelsXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>',
    "</Relationships>",
  ].join("\n");
}

function buildDocumentRelsXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '  <Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
    "</Relationships>",
  ].join("\n");
}

function buildStylesXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
    "  <w:docDefaults>",
    "    <w:rPrDefault>",
    "      <w:rPr>",
    '        <w:rFonts w:ascii="Segoe UI" w:hAnsi="Segoe UI" w:eastAsia="Microsoft YaHei" w:cs="Segoe UI"/>',
    '        <w:sz w:val="21"/>',
    '        <w:szCs w:val="21"/>',
    '        <w:color w:val="1E293B"/>',
    "      </w:rPr>",
    "    </w:rPrDefault>",
    "  </w:docDefaults>",
    '  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">',
    '    <w:name w:val="Normal"/>',
    '    <w:pPr><w:spacing w:after="100" w:line="276" w:lineRule="auto"/></w:pPr>',
    "  </w:style>",
    '  <w:style w:type="paragraph" w:styleId="Heading1">',
    '    <w:name w:val="heading 1"/>',
    '    <w:basedOn w:val="Normal"/>',
    "    <w:pPr>",
    "      <w:keepNext/>",
    '      <w:spacing w:before="80" w:after="140"/>',
    '      <w:pBdr><w:bottom w:val="single" w:sz="8" w:space="6" w:color="0D9488"/></w:pBdr>',
    "    </w:pPr>",
    "    <w:rPr>",
    "      <w:b/>",
    '      <w:sz w:val="38"/>',
    '      <w:szCs w:val="38"/>',
    '      <w:color w:val="0F172A"/>',
    "    </w:rPr>",
    "  </w:style>",
    '  <w:style w:type="paragraph" w:styleId="Heading2">',
    '    <w:name w:val="heading 2"/>',
    '    <w:basedOn w:val="Normal"/>',
    "    <w:pPr>",
    "      <w:keepNext/>",
    '      <w:spacing w:before="240" w:after="100"/>',
    "    </w:pPr>",
    "    <w:rPr>",
    "      <w:b/>",
    '      <w:sz w:val="28"/>',
    '      <w:szCs w:val="28"/>',
    '      <w:color w:val="0F172A"/>',
    "    </w:rPr>",
    "  </w:style>",
    '  <w:style w:type="paragraph" w:styleId="MetaLine">',
    '    <w:name w:val="MetaLine"/>',
    '    <w:basedOn w:val="Normal"/>',
    '    <w:pPr><w:spacing w:after="120"/></w:pPr>',
    "    <w:rPr>",
    '      <w:sz w:val="18"/>',
    '      <w:szCs w:val="18"/>',
    '      <w:color w:val="64748B"/>',
    "    </w:rPr>",
    "  </w:style>",
    '  <w:style w:type="paragraph" w:styleId="BulletItem">',
    '    <w:name w:val="BulletItem"/>',
    '    <w:basedOn w:val="Normal"/>',
    '    <w:pPr><w:ind w:left="360"/><w:spacing w:after="80"/></w:pPr>',
    "  </w:style>",
    "</w:styles>",
  ].join("\n");
}

function paragraphXml(text: string, styleId = "Normal"): string {
  const lines = text.split(/\r\n|\r|\n/);
  const runs = lines
    .map((line, idx) => `${idx > 0 ? "<w:br/>" : ""}<w:t xml:space="preserve">${escapeXml(line)}</w:t>`)
    .join("");
  return `<w:p><w:pPr><w:pStyle w:val="${styleId}"/></w:pPr><w:r>${runs}</w:r></w:p>`;
}

function utteranceParagraphXml(u: UtteranceRecord, lang: UiLanguage): string {
  const ts = `[${formatRelativeTime(u.relativeSec)}] `;
  const speakerPart = `${u.speaker}`;
  const tagPart = u.tag !== "none" ? ` [${getTagLabel(u.tag, lang)}]` : "";
  const textLines = String(u.text || "").split(/\r\n|\r|\n/);
  const textRuns = textLines
    .map(
      (line, idx) =>
        `${idx > 0 ? "<w:br/>" : ""}<w:t xml:space="preserve">${idx === 0 ? ": " : ""}${escapeXml(line)}</w:t>`,
    )
    .join("");
  return [
    "<w:p>",
    '  <w:pPr><w:spacing w:after="100"/></w:pPr>',
    `  <w:r><w:rPr><w:color w:val="64748B"/><w:sz w:val="18"/></w:rPr><w:t xml:space="preserve">${escapeXml(ts)}</w:t></w:r>`,
    `  <w:r><w:rPr><w:b/><w:color w:val="0F172A"/></w:rPr><w:t xml:space="preserve">${escapeXml(speakerPart)}</w:t></w:r>`,
    tagPart
      ? `  <w:r><w:rPr><w:b/><w:color w:val="0D9488"/><w:sz w:val="18"/></w:rPr><w:t xml:space="preserve">${escapeXml(tagPart)}</w:t></w:r>`
      : "",
    `  <w:r>${textRuns}</w:r>`,
    "</w:p>",
  ]
    .filter(Boolean)
    .join("\n");
}

function tableCellXml(text: string, widthTwips: number, isHeader = false): string {
  const shd = isHeader ? '<w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/>' : "";
  const bold = isHeader ? "<w:b/>" : "";
  return [
    "<w:tc>",
    `  <w:tcPr><w:tcW w:w="${widthTwips}" w:type="dxa"/>${shd}</w:tcPr>`,
    `  <w:p><w:pPr><w:spacing w:before="40" w:after="40"/></w:pPr><w:r><w:rPr>${bold}<w:sz w:val="19"/></w:rPr><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`,
    "</w:tc>",
  ].join("");
}

function buildSpeakerTableXml(stats: readonly SpeakerStat[], isZh: boolean): string {
  const headers = isZh
    ? ["发言人", "发言次数", "字/词数", "占比"]
    : ["Speaker", "Turns", "Words", "Share"];
  const widths = [4200, 1600, 1800, 1900];

  const headerRow = `<w:tr>${headers.map((h, i) => tableCellXml(h, widths[i]!, true)).join("")}</w:tr>`;
  const bodyRows = stats
    .map((s) => {
      const vals = [
        s.speaker,
        String(s.utteranceCount),
        String(s.wordCount),
        `${s.sharePercent.toFixed(1)}%`,
      ];
      return `<w:tr>${vals.map((v, i) => tableCellXml(v, widths[i]!, false)).join("")}</w:tr>`;
    })
    .join("\n");

  const gridCols = widths.map((w) => `<w:gridCol w:w="${w}"/>`).join("");

  return [
    "<w:tbl>",
    "  <w:tblPr>",
    '    <w:tblW w:w="9500" w:type="dxa"/>',
    "    <w:tblBorders>",
    '      <w:top w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>',
    '      <w:left w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>',
    '      <w:bottom w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>',
    '      <w:right w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>',
    '      <w:insideH w:val="single" w:sz="4" w:space="0" w:color="E2E8F0"/>',
    '      <w:insideV w:val="single" w:sz="4" w:space="0" w:color="E2E8F0"/>',
    "    </w:tblBorders>",
    "  </w:tblPr>",
    `  <w:tblGrid>${gridCols}</w:tblGrid>`,
    headerRow,
    bodyRows,
    "</w:tbl>",
  ].join("\n");
}

function stripInlineMarkdownSyntax(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*(?!\s)([^*]+)(?<!\s)\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1");
}

function appendSummaryParagraphs(bodyParts: string[], markdown: string): void {
  const lines = markdown.split(/\r?\n/);
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "---" || /^\|[\s:|-]+\|?$/.test(trimmed)) continue;
    // Skip raw pipe-delimited Markdown table rows (structured OOXML Speaker Table is rendered cleanly below)
    if (trimmed.startsWith("|") && trimmed.endsWith("|")) continue;
    const hMatch = /^#{1,4}\s+(.+)$/.exec(trimmed);
    if (hMatch) {
      bodyParts.push(paragraphXml(stripInlineMarkdownSyntax(hMatch[1]!), "Heading2"));
      continue;
    }
    if (/^\d+\.\s+/.test(trimmed)) {
      bodyParts.push(paragraphXml(stripInlineMarkdownSyntax(trimmed), "BulletItem"));
      continue;
    }
    if (/^[-*]\s+/.test(trimmed)) {
      const cleaned = stripInlineMarkdownSyntax(
        trimmed
          .replace(/^[-*]\s+\[\s\]\s+/, "☐ ")
          .replace(/^[-*]\s+\[[xX]\]\s+/, "☑ ")
          .replace(/^[-*]\s+/, "• "),
      );
      bodyParts.push(paragraphXml(cleaned, "BulletItem"));
      continue;
    }
    bodyParts.push(paragraphXml(stripInlineMarkdownSyntax(trimmed.replace(/^>\s*/, "")), "Normal"));
  }
}

export function buildMeetingDocumentXml(input: BuildMeetingDocxInput): string {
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

  const bodyParts: string[] = [];

  bodyParts.push(paragraphXml(meeting.title || "Meeting Notes", "Heading1"));
  const metaLine = isZh
    ? `${getPlatformLabel(meeting.platform, lang)} · ${dateLabel} · 时长 ${durationLabel} · ${utterances.length} 条字幕 · ${analysis.totalWords} 字/词 · 由默记 MuteJot 本地生成`
    : `${getPlatformLabel(meeting.platform, lang)} · ${dateLabel} · ${durationLabel} · ${utterances.length} lines · ${analysis.totalWords} words · Generated locally with MuteJot`;
  bodyParts.push(paragraphXml(metaLine, "MetaLine"));

  // Summary section
  if (summary?.markdown?.trim()) {
    bodyParts.push(paragraphXml(isZh ? "会议纪要" : "Meeting Summary", "Heading2"));
    appendSummaryParagraphs(bodyParts, summary.markdown);
  } else if (analysis.actions.length > 0 || analysis.decisions.length > 0) {
    bodyParts.push(paragraphXml(isZh ? "核心要点与待办" : "Key Decisions & Action Items", "Heading2"));
    for (const d of analysis.decisions) {
      bodyParts.push(paragraphXml(`• [${d.speaker}] ${d.text}`, "BulletItem"));
    }
    for (const a of analysis.actions) {
      bodyParts.push(paragraphXml(`☐ [${a.speaker}] ${a.text}`, "BulletItem"));
    }
  }

  // Speaker breakdown table
  if (analysis.speakerStats.length > 0) {
    bodyParts.push(paragraphXml(isZh ? "发言占比统计" : "Speaker Breakdown", "Heading2"));
    bodyParts.push(buildSpeakerTableXml(analysis.speakerStats, isZh));
  }

  // Full timestamped transcript
  bodyParts.push(paragraphXml(isZh ? "完整带时间戳逐字稿" : "Full Timestamped Transcript", "Heading2"));
  if (utterances.length === 0) {
    bodyParts.push(paragraphXml(isZh ? "暂无字幕记录。" : "No transcript lines recorded.", "Normal"));
  } else {
    for (const u of utterances) {
      bodyParts.push(utteranceParagraphXml(u, lang));
    }
  }

  // A4 page setup (11906 x 16838 twips = 210mm x 297mm)
  bodyParts.push(
    [
      "<w:sectPr>",
      '  <w:pgSz w="11906" h="16838"/>',
      '  <w:pgMar top="1134" right="1134" bottom="1134" left="1134" header="708" footer="708" gutter="0"/>',
      "</w:sectPr>",
    ].join("\n"),
  );

  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
    "  <w:body>",
    ...bodyParts,
    "  </w:body>",
    "</w:document>",
  ].join("\n");
}

export async function buildMeetingDocx(input: BuildMeetingDocxInput): Promise<Uint8Array> {
  const entries: ZipEntryInput[] = [
    { path: "[Content_Types].xml", data: buildContentTypesXml() },
    { path: "_rels/.rels", data: buildRootRelsXml() },
    { path: "word/styles.xml", data: buildStylesXml() },
    { path: "word/_rels/document.xml.rels", data: buildDocumentRelsXml() },
    { path: "word/document.xml", data: buildMeetingDocumentXml(input) },
  ];
  return buildZip(entries);
}
