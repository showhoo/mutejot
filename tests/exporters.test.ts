import assert from "node:assert/strict";
import test from "node:test";
import { generateOfflineSummary } from "../src/ai/summarizer.js";
import { createSampleMeetingBundle } from "../src/core/transcript-parser.js";
import { buildMeetingDocx } from "../src/export/docx-exporter.js";
import { exportInteractiveHtml } from "../src/export/html-exporter.js";
import { exportMarkdown } from "../src/export/markdown-exporter.js";
import {
  exportSrt,
  exportVtt,
  formatSrtTimestamp,
  formatVttTimestamp,
} from "../src/export/srt-vtt-exporter.js";
import { decodeUtf8, readZipEntries } from "../src/export/zip-writer.js";

test("Markdown exporter outputs valid YAML frontmatter, action checkboxes, speaker table, and transcript", () => {
  const demo = createSampleMeetingBundle("en");
  const summaryMd = generateOfflineSummary(demo.meeting, demo.utterances, "executive", "en");
  const md = exportMarkdown({
    meeting: demo.meeting,
    utterances: demo.utterances,
    summary: {
      id: "sum_1",
      meetingId: demo.meeting.id,
      provider: "offline",
      templateId: "executive",
      markdown: summaryMd,
      createdAt: Date.now(),
    },
  });

  assert.match(md, /^---\ntitle: /);
  assert.match(md, /generator: "MuteJot"/);
  assert.match(md, /## Action Items/);
  assert.match(md, /- \[ \]/);
  assert.match(md, /## Speaker Breakdown/);
  assert.match(md, /## Full Timestamped Transcript/);
  assert.match(md, /`\[00:10\]` \*\*Maya Lin \(PM\)\*\*/);
});

test("SRT and WebVTT exporters produce exact timestamps and valid cue syntax", () => {
  assert.equal(formatSrtTimestamp(0), "00:00:00,000");
  assert.equal(formatSrtTimestamp(3_723_456), "01:02:03,456");
  assert.equal(formatVttTimestamp(3_723_456), "01:02:03.456");

  const demo = createSampleMeetingBundle("en");
  const srt = exportSrt(demo.utterances);
  assert.match(srt, /^1\n00:00:10,000 --> 00:00:/);
  assert.match(srt, /Maya Lin \(PM\): Morning everyone!/);

  const vtt = exportVtt(demo.utterances, demo.meeting.title);
  assert.match(vtt, /^WEBVTT - Q3 Product Launch/);
  assert.match(vtt, /00:00:10\.000 --> 00:00:/);
  assert.match(vtt, /<v Maya Lin \(PM\)>Morning everyone!/);
});

test("Interactive HTML exporter strictly escapes XSS payloads and contains zero external URLs", () => {
  const demo = createSampleMeetingBundle("en");
  demo.meeting.title = `Q3 Review <script>alert("xss")</script>`;
  demo.utterances[0]!.speaker = `Bob" onclick="evil()`;
  demo.utterances[0]!.text = `<img src=x onerror=alert(1)> & normal text`;

  const html = exportInteractiveHtml({
    meeting: demo.meeting,
    utterances: demo.utterances,
    summary: {
      id: "s1",
      meetingId: demo.meeting.id,
      provider: "offline",
      templateId: "executive",
      markdown: "## Summary\n- <script>bad()</script>",
      createdAt: Date.now(),
    },
  });

  assert.equal(html.includes(`<script>alert("xss")</script>`), false);
  assert.equal(html.includes(`<img src=x onerror=alert(1)>`), false);
  assert.equal(html.includes(`<script>bad()</script>`), false);
  assert.equal(html.includes("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;"), true);
  assert.equal(/https?:\/\//i.test(html), false, "Exported HTML must have zero external URLs");
  assert.match(html, /@media print/);
  assert.match(html, /id="mj-search"/);
});

test("OOXML .docx exporter builds valid PKZIP archive with speaker table, summary, transcript, and XML 1.0 surrogate safety", async () => {
  const demo = createSampleMeetingBundle("zh-CN");
  // Inject unpaired lone UTF-16 surrogate + control char alongside valid astral emoji 🚀
  demo.utterances[0]!.text = `你好 \uD800\x07 火箭 🚀 & <xml> "ok"`;

  const summaryMd = generateOfflineSummary(demo.meeting, demo.utterances, "executive", "zh-CN");
  const docxBytes = await buildMeetingDocx({
    meeting: demo.meeting,
    utterances: demo.utterances,
    summary: {
      id: "sum_docx",
      meetingId: demo.meeting.id,
      provider: "offline",
      templateId: "executive",
      markdown: summaryMd,
      createdAt: Date.now(),
    },
  });

  // Verify PKZIP signature & full decompression + CRC32 integrity via zip-writer reader
  assert.equal(docxBytes[0], 0x50);
  assert.equal(docxBytes[1], 0x4b);

  const entries = await readZipEntries(docxBytes);
  assert.ok(entries.has("[Content_Types].xml"));
  assert.ok(entries.has("_rels/.rels"));
  assert.ok(entries.has("word/styles.xml"));
  assert.ok(entries.has("word/_rels/document.xml.rels"));
  assert.ok(entries.has("word/document.xml"));

  const docXml = decodeUtf8(entries.get("word/document.xml")!);
  assert.match(docXml, /<w:tbl>/, "DOCX should include OOXML speaker stats table");
  assert.match(docXml, /火箭 🚀 &amp; &lt;xml&gt; &quot;ok&quot;/);
  assert.equal(docXml.includes("\uD800"), false, "Unpaired UTF-16 surrogate must be stripped");
  assert.equal(docXml.includes("\x07"), false, "XML 1.0 illegal C0 control char must be stripped");
});
