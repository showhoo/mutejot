import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  analyzeMeetingOffline,
  detectActionOwner,
  detectDeadline,
  extractKeyTopics,
  generateByokSummary,
  generateOfflineSummary,
  redactSecrets,
  testByokConnection,
} from "../src/ai/summarizer.js";
import {
  CaptionMerger,
  computeTextOverlap,
} from "../src/core/caption-merger.js";
import {
  createSampleMeetingBundle,
  parseTranscriptText,
} from "../src/core/transcript-parser.js";
import { buildMeetingDocx } from "../src/export/docx-exporter.js";
import { exportInteractiveHtml } from "../src/export/html-exporter.js";
import { exportMarkdown } from "../src/export/markdown-exporter.js";
import { decodeUtf8, readZipEntries } from "../src/export/zip-writer.js";
import { slugifyFilename } from "../src/shared/dom-safe.js";
import {
  extractMeetingRoute,
  extractOriginPattern,
  normalizeByokBaseUrl,
  openSidebarSync,
  requestOriginPermissionSync,
} from "../src/shared/platform.js";
import {
  formatIsoDate,
  formatIsoTimestamp,
  type ByokSettings,
  type UtteranceRecord,
} from "../src/shared/types.js";
import {
  isQuotaExceededError,
  parseMeetingBackupJson,
  recomputeMeetingMetadata,
  renameSpeakerInUtterances,
  serializeMeetingBackup,
  StorageQuotaError,
} from "../src/storage/meeting-db.js";

const root = process.cwd();

test("CJK CaptionMerger: merges Chinese ASR growth/punctuation/revisions without letting short turns overwrite long captions", () => {
  const base = 1_750_000_000_000;
  const merger = new CaptionMerger({ meetingId: "mtg_cjk", startedAt: base });

  // Incremental Chinese growth + punctuation insertion
  assert.equal(
    merger.ingest({ speaker: "张经理", text: "我们今天先确认", timestampMs: base + 1000 }).action,
    "appended",
  );
  assert.equal(
    merger.ingest({ speaker: "张经理", text: "我们今天先确认一下客户端的发布排期和接口文档", timestampMs: base + 2500 }).action,
    "updated",
  );
  assert.equal(
    merger.ingest({ speaker: "张经理", text: "我们今天先确认一下，客户端的发布排期和接口文档。", timestampMs: base + 3500 }).action,
    "updated",
  );

  // Stale short Chinese truncated re-emit MUST be ignored (never truncate!)
  assert.equal(
    merger.ingest({ speaker: "张经理", text: "我们今天先确认", timestampMs: base + 4200 }).action,
    "ignored",
  );

  // Completely different short Chinese sentence sharing common chars (我/的/确/认) MUST append as a new turn!
  const nextTurn = merger.ingest({
    speaker: "张经理",
    text: "好的我确认了",
    timestampMs: base + 5000,
  });
  assert.equal(nextTurn.action, "appended");

  // Genuine Chinese ASR tail revision ("发布几话" -> "发布计划") MUST update in-place
  merger.ingest({ speaker: "李工", text: "今天我们主要讨论发布几话", timestampMs: base + 7000 });
  const revised = merger.ingest({ speaker: "李工", text: "今天我们主要讨论发布计划", timestampMs: base + 8500 });
  assert.equal(revised.action, "updated");

  const list = merger.getUtterances();
  assert.equal(list.length, 3);
  assert.equal(list[0]!.text, "我们今天先确认一下，客户端的发布排期和接口文档。");
  assert.equal(list[1]!.text, "好的我确认了");
  assert.equal(list[2]!.text, "今天我们主要讨论发布计划");
  assert.ok(computeTextOverlap("我们今天主要讨论发布几话", "我们今天主要讨论发布计划") >= 0.7);
  assert.ok(
    computeTextOverlap("我们今天先确认一下客户端的发布排期和接口文档", "好的我确认了") < 0.35,
  );
});

test("CaptionMerger handles 1,200+ long-meeting captions in O(1) per tick with exact counters", () => {
  const base = 1_750_000_000_000;
  const merger = new CaptionMerger({ meetingId: "mtg_long", startedAt: base });
  const speakers = ["Alice", "Bob", "Carol", "Dave", "陈默", "林然"];

  const startMs = Date.now();
  for (let i = 0; i < 1200; i++) {
    const spk = speakers[i % speakers.length]!;
    merger.ingest({
      speaker: spk,
      text: `Turn ${i} update on module ${i % 17} with verified status.`,
      timestampMs: base + i * 2000,
      nodeKey: `meet:${i}`,
    });
  }
  const elapsedMs = Date.now() - startMs;

  assert.equal(merger.getUtteranceCount(), 1200);
  assert.equal(merger.getParticipants().length, 6);
  assert.ok(merger.getTotalWordCount() >= 10_000);
  assert.ok(elapsedMs < 1500, `Expected fast O(1) ingestion for 1,200 captions, took ${elapsedMs}ms`);
});

test("Transcript parser handles WebVTT voice classes, HTML tags, entities, BOM, CRLF, >=1h timestamps & malformed blocks", () => {
  const vtt = [
    "\uFEFFWEBVTT - Long Sync",
    "",
    "STYLE",
    "::cue { color: white; }",
    "",
    "NOTE this comment mentions 00:00:01.000 --> 00:00:02.000 and must be skipped",
    "",
    "malformed --> block without valid timestamps",
    "Should not crash or emit",
    "   ",
    "1",
    "01:02:03.500 --> 01:02:09.000 align:start position:10%",
    "<i><v.loud.first Alice Chen>We &amp; Bob reviewed &lt;v0.1.0&gt; <01:02:05.000>today.</v></i>",
    "  ",
    "2",
    "01:05:10.000 --> 01:05:15.000",
    "<v Bob><c.cyan>First line</c></v>",
    "<v Carol>Second speaker in same cue</v>",
  ].join("\r\n");

  const parsed = parseTranscriptText(vtt, { title: "Long VTT" });
  assert.equal(parsed.utterances.length, 3);
  assert.equal(parsed.utterances[0]!.speaker, "Alice Chen");
  assert.equal(parsed.utterances[0]!.text, "We & Bob reviewed <v0.1.0> today.");
  assert.equal(parsed.utterances[0]!.relativeSec, 3724);
  assert.equal(parsed.utterances[1]!.speaker, "Bob");
  assert.equal(parsed.utterances[1]!.text, "First line");
  assert.equal(parsed.utterances[1]!.relativeSec, 3910);
  assert.equal(parsed.utterances[2]!.speaker, "Carol");
  assert.equal(parsed.utterances[2]!.text, "Second speaker in same cue");

  // Plain text untimestamped line after timestamped >=1h line stays monotonic
  const plain = "\uFEFF[01:00:00] Dana: Start review.\r\nEli: Follow-up comment without timestamp.";
  const parsedPlain = parseTranscriptText(plain);
  assert.equal(parsedPlain.utterances.length, 2);
  assert.equal(parsedPlain.utterances[0]!.relativeSec, 3600);
  assert.ok(parsedPlain.utterances[1]!.relativeSec > 3600);
});

test("Offline summarizer extracts Chinese owner/deadline patterns, clean topics without stopwords, and avoids decision/action false positives", () => {
  const now = Date.now();
  const utterances: UtteranceRecord[] = [
    {
      id: "u1",
      meetingId: "m1",
      speaker: "王总",
      text: "我们决定本周四先发布 Q3 架构升级方案，不再额外增加范围。",
      timestampMs: now + 5_000,
      relativeSec: 5,
      tag: "none",
      pinned: false,
    },
    {
      id: "u2",
      meetingId: "m1",
      speaker: "王总",
      text: "接口文档这件事由张三负责，周五前完成并同步给测试组。",
      timestampMs: now + 20_000,
      relativeSec: 20,
      tag: "none",
      pinned: false,
    },
    {
      id: "u3",
      meetingId: "m1",
      speaker: "李四",
      text: "我会在明天下午 5 点前确认并发送私有化部署方案给客户。",
      timestampMs: now + 40_000,
      relativeSec: 40,
      tag: "none",
      pinned: false,
    },
    {
      id: "u4",
      meetingId: "m1",
      speaker: "赵敏",
      text: "私有化部署方案是否需要支持离线 Ollama 推理？",
      timestampMs: now + 60_000,
      relativeSec: 60,
      tag: "none",
      pinned: false,
    },
  ];

  const analysis = analyzeMeetingOffline(utterances);
  assert.equal(analysis.decisions.length, 1);
  // Pure decision mentioning 本周四 must NOT falsely appear as an action item
  assert.equal(analysis.actions.length, 2);
  assert.equal(detectActionOwner(utterances[1]!), "张三");
  assert.equal(analysis.actions[0]!.speaker, "张三");
  assert.equal(analysis.actions[0]!.deadline, "周五前");
  assert.equal(detectDeadline(utterances[2]!.text), "明天下午 5 点前");
  assert.equal(analysis.questions.length, 1);

  const topics = extractKeyTopics(utterances, 6);
  assert.ok(topics.length >= 2);
  // Ensure junk stopwords are excluded
  assert.ok(!topics.includes("直接"));
  assert.ok(!topics.includes("负责"));
  assert.ok(!topics.includes("本周"));

  // Check English demo topics contain no weak stopwords like "include" or "monday"
  const enDemo = createSampleMeetingBundle("en");
  const enTopics = extractKeyTopics(enDemo.utterances, 6);
  assert.ok(!enTopics.some((w) => /^(?:include|monday|friday|tomorrow)$/i.test(w)));

  const zhMd = generateOfflineSummary(
    {
      id: "m1",
      title: "Q3 架构同步",
      platform: "google-meet",
      url: "",
      startedAt: now,
      endedAt: now + 120_000,
      language: "zh-CN",
      participants: ["王总", "李四", "赵敏"],
      utteranceCount: utterances.length,
      wordCount: 90,
      tags: [],
      status: "ended",
    },
    utterances,
    "executive",
    "zh-CN",
  );
  assert.match(zhMd, /\*\*张三\*\*/);
  assert.match(zhMd, /周五前/);
});

test("BYOK client hardening: strict HTTPS/localhost validation, key-fragment redaction, malformed JSON handling, AbortController & testByokConnection", async () => {
  // Strict origin validation
  assert.equal(extractOriginPattern("https://api.openai.com/v1"), "https://api.openai.com/*");
  assert.equal(extractOriginPattern("http://127.0.0.1:11434"), "http://127.0.0.1/*");
  assert.equal(extractOriginPattern("http://localhost:11434/api/chat"), "http://localhost/*");
  assert.equal(extractOriginPattern("http://evil.example.com/v1"), null);
  assert.equal(extractOriginPattern("http://[::1]:11434"), null);
  assert.equal(extractOriginPattern("https://user:pass@api.openai.com/v1"), null);
  assert.equal(extractOriginPattern("javascript:alert(1)"), null);

  // Redacts full key, URL-encoded key, prefix/suffix fragments, and Bearer tokens
  const secretKey = ["sk", "proj", "AlphaBeta99887766Z"].join("-");
  const leaked = `Invalid key ${secretKey} (prefix=${secretKey.slice(0, 8)} suffix=${secretKey.slice(-6)} header=Bearer ${secretKey})`;
  const scrubbed = redactSecrets(leaked, secretKey);
  assert.equal(scrubbed.includes(secretKey), false);
  assert.equal(scrubbed.includes(secretKey.slice(0, 8)), false);
  assert.equal(scrubbed.includes(secretKey.slice(-6)), false);
  assert.match(scrubbed, /\[REDACTED\]/);

  const demo = createSampleMeetingBundle("en");
  const settings: ByokSettings = {
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    apiKey: secretKey,
    model: "gpt-4o-mini",
    templateId: "executive",
  };

  // Malformed HTML 200 response handled cleanly with secret scrubbing
  const htmlFetch = (async () =>
    new Response(`<html>Bad Gateway ${secretKey.slice(0, 8)}</html>`, { status: 200 })) as typeof fetch;
  await assert.rejects(
    () => generateByokSummary(demo.meeting, demo.utterances, settings, "en", htmlFetch),
    (err: Error) => {
      assert.match(err.message, /invalid JSON/i);
      assert.equal(err.message.includes(secretKey.slice(0, 8)), false);
      return true;
    },
  );

  // Array message.content supported on OpenAI-compatible responses
  const arrayContentFetch = (async () =>
    new Response(
      JSON.stringify({
        choices: [{ message: { content: [{ type: "text", text: "# Array Content Summary" }] } }],
      }),
      { status: 200 },
    )) as typeof fetch;
  const arrOut = await generateByokSummary(demo.meeting, demo.utterances, settings, "en", arrayContentFetch);
  assert.equal(arrOut, "# Array Content Summary");

  // User-cancellable AbortController stops request cleanly
  const controller = new AbortController();
  const slowFetch = (async (_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_res, rej) => {
      init?.signal?.addEventListener("abort", () => {
        const e = new Error("aborted");
        e.name = "AbortError";
        rej(e);
      });
    })) as typeof fetch;
  const pending = generateByokSummary(demo.meeting, demo.utterances, settings, "en", slowFetch, {
    signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(() => pending, (err: Error) => err.name === "AbortError");

  // testByokConnection works cleanly
  const okPingFetch = (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] }), {
      status: 200,
    })) as typeof fetch;
  assert.equal(await testByokConnection(settings, okPingFetch), "OK");
});

test("Exporters & Backup hardening: safe filenames, DOCX tblGrid + XML 1.0, HTML XSS/print/dark toggle, and backup timestamp clamping", async () => {
  // Windows/macOS forbidden chars, control chars, reserved device names, empty/symbols fallback
  assert.equal(slugifyFilename('Q3: <Launch> / "Final"? *Notes*\x07'), "Q3-Launch-Final-Notes");
  assert.equal(slugifyFilename("CON"), "mutejot-meeting-con");
  assert.equal(slugifyFilename("NUL"), "mutejot-meeting-nul");
  assert.equal(slugifyFilename("COM1"), "mutejot-meeting-com1");
  assert.equal(slugifyFilename("***///???"), "mutejot-meeting");

  // Out-of-range timestamps clamped safely — never throw RangeError
  assert.equal(formatIsoDate(9e16).length, 10);
  assert.equal(formatIsoTimestamp(-99999).endsWith("Z"), true);

  const demo = createSampleMeetingBundle("en");
  // Extreme XSS payload with </script> breakout attempt
  const xssPayload = `</script><img src=x onerror=alert(1)>`;
  demo.meeting.title = `Sync ${xssPayload}`;
  demo.utterances[0]!.speaker = `Alice ${xssPayload}`;
  demo.utterances[0]!.text = `Note ${xssPayload} & *italic*`;
  demo.utterances[1]!.speaker = `alice ${xssPayload}`; // duplicate case speaker

  const html = exportInteractiveHtml({
    meeting: demo.meeting,
    utterances: demo.utterances,
    summary: {
      id: "s_xss",
      meetingId: demo.meeting.id,
      provider: "offline",
      templateId: "executive",
      markdown: `## Summary\n\n| Speaker | Turns |\n| --- | ---: |\n| Alice | 2 |\n\n- [ ] **Bob**: check ${xssPayload}`,
      createdAt: Date.now(),
    },
  });
  assert.equal(html.includes(xssPayload), false, "Raw </script><img> payload must never appear");
  assert.equal(html.includes("&lt;/script&gt;&lt;img"), true);
  assert.equal(/https?:\/\//i.test(html), false);
  assert.match(html, /:root\[data-theme="dark"\][\s\S]*--bg:\s*#ffffff/); // dark-mode print override
  assert.match(html, /prefers-color-scheme: dark/); // dark toggle matchMedia check

  // DOCX includes <w:tblGrid>, strips illegal XML 1.0 control chars & lone surrogates
  demo.utterances[0]!.text = `Clean \x00\x0B\x0C\x1F\uD800\uDC01🚀 & ok`;
  const docxBytes = await buildMeetingDocx({
    meeting: demo.meeting,
    utterances: demo.utterances,
    summary: {
      id: "s_doc",
      meetingId: demo.meeting.id,
      provider: "offline",
      templateId: "executive",
      markdown: "## Summary\n| Speaker | Turns |\n| --- | --- |\n| Alice | 1 |\n- [ ] **Alice**: *Due: Friday*",
      createdAt: Date.now(),
    },
  });
  const entries = await readZipEntries(docxBytes);
  const docXml = decodeUtf8(entries.get("word/document.xml")!);
  assert.match(docXml, /<w:tblGrid><w:gridCol /);
  assert.equal(/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(docXml), false);
  assert.equal(docXml.includes("| Speaker |"), false, "Raw pipe table should not duplicate OOXML table");
  assert.equal(docXml.includes("*Due: Friday*"), false, "Inline markdown asterisks should be cleaned in DOCX");

  // Backup importer clamps out-of-range timestamps, strips control chars, rejects prototype keys
  const crafted = JSON.stringify({
    format: "mutejot-backup",
    version: 1,
    bundles: [
      {
        meeting: {
          title: "Crafted\x07 Meeting",
          platform: "unknown-hack",
          startedAt: 9e16,
          endedAt: 1e18,
          url: "javascript:alert(1)",
        },
        utterances: [
          {
            speaker: "Bob\x00",
            text: "Hello\x07 world",
            relativeSec: 999_999_999,
            timestampMs: -500,
            tag: "evil-tag",
          },
        ],
        summaries: [],
      },
    ],
  });
  const restored = parseMeetingBackupJson(crafted);
  assert.equal(restored.length, 1);
  assert.equal(restored[0]!.meeting.title, "Crafted Meeting");
  assert.equal(restored[0]!.meeting.platform, "imported");
  assert.equal(restored[0]!.meeting.url, "");
  assert.equal(restored[0]!.utterances[0]!.tag, "none");
  assert.ok(restored[0]!.utterances[0]!.relativeSec <= 604_800);
  // Must export to Markdown without throwing RangeError
  assert.match(
    exportMarkdown({ meeting: restored[0]!.meeting, utterances: restored[0]!.utterances }),
    /^---\ntitle:/,
  );
  // Ensure serializeMeetingBackup never includes apiKey
  const roundTripJson = serializeMeetingBackup(restored);
  assert.equal(roundTripJson.includes("apiKey"), false);

  // StorageQuotaError detection
  assert.equal(isQuotaExceededError(new StorageQuotaError()), true);
  assert.equal(isQuotaExceededError({ name: "QuotaExceededError" }), true);
  assert.equal(isQuotaExceededError({ name: "NS_ERROR_DOM_QUOTA_REACHED" }), true);
  assert.equal(isQuotaExceededError(new Error("other")), false);
});

test("MV3 synchronous user-gesture contracts, SPA meeting route detection & static HTML dialog semantics", () => {
  // 1. Synchronous openSidebarSync invokes sidebarAction.open on tick 1 before any microtask
  const g = globalThis as Record<string, unknown>;
  const prevBrowser = g.browser;
  const order: string[] = [];
  g.browser = {
    sidebarAction: {
      open() {
        order.push("sidebarAction.open");
        return Promise.resolve();
      },
    },
    permissions: {
      request(opts: { origins: string[] }) {
        order.push(`permissions.request:${opts.origins[0]}`);
        return Promise.resolve(true);
      },
    },
  };
  try {
    const sbRes = openSidebarSync();
    order.push("after-openSidebarSync");
    assert.equal(sbRes.invoked, true);
    assert.deepEqual(order.slice(0, 2), ["sidebarAction.open", "after-openSidebarSync"]);

    const permPromise = requestOriginPermissionSync("https://api.openai.com/*");
    order.push("after-requestOriginPermissionSync");
    assert.ok(permPromise instanceof Promise);
    assert.equal(order[2], "permissions.request:https://api.openai.com/*");
    assert.equal(order[3], "after-requestOriginPermissionSync");
  } finally {
    if (prevBrowser === undefined) delete g.browser;
    else g.browser = prevBrowser;
  }

  // 2. Verify popup.ts btnSidebar & hub.ts btnGenerate/btnByokTest handlers are non-async (zero await before gesture API!)
  const popupSrc = fs.readFileSync(path.join(root, "src/ui/popup.ts"), "utf8");
  assert.match(popupSrc, /btnSidebar\.addEventListener\("click",\s*\(\)\s*=>\s*\{/);
  assert.equal(/btnSidebar\.addEventListener\("click",\s*async/.test(popupSrc), false);

  const hubSrc = fs.readFileSync(path.join(root, "src/ui/hub.ts"), "utf8");
  assert.match(hubSrc, /btnGenerate\.addEventListener\("click",\s*\(\)\s*=>\s*\{/);
  assert.equal(/btnGenerate\.addEventListener\("click",\s*async/.test(hubSrc), false);
  assert.match(hubSrc, /btnByokTest\.addEventListener\("click",\s*\(\)\s*=>\s*\{/);
  assert.equal(/btnByokTest\.addEventListener\("click",\s*async/.test(hubSrc), false);

  // 3. SPA meeting route extraction distinguishes rooms while ignoring query params
  assert.equal(
    extractMeetingRoute("https://meet.google.com/aaa-bbbb-ccc?authuser=0&pli=1"),
    "https://meet.google.com/aaa-bbbb-ccc",
  );
  assert.notEqual(
    extractMeetingRoute("https://meet.google.com/aaa-bbbb-ccc"),
    extractMeetingRoute("https://meet.google.com/xxx-yyyy-zzz"),
  );

  // 4. Native <dialog> elements declare aria-labelledby and omit redundant role/aria-modal
  const hubHtml = fs.readFileSync(path.join(root, "extension/hub.html"), "utf8");
  const dialogs = hubHtml.match(/<dialog\b[^>]*>/gi) ?? [];
  assert.equal(dialogs.length, 3);
  for (const tag of dialogs) {
    assert.match(tag, /\baria-labelledby=/);
    assert.equal(/\brole\s*=\s*["']dialog["']/i.test(tag), false);
    assert.equal(/\baria-modal=/i.test(tag), false);
  }

  // 5. BYOK URL placeholder includes valid https:// scheme & search/note inputs carry aria-label
  assert.match(hubHtml, /id="byok-baseurl"[^>]*placeholder="https:\/\/api\.openai\.com\/v1"/);
  assert.match(hubHtml, /id="hub-meeting-search"[^>]*aria-label=/);
  assert.match(hubHtml, /id="hub-utt-search"[^>]*aria-label=/);
  assert.match(hubHtml, /id="hub-note-speaker"[^>]*aria-label=/);
  assert.match(hubHtml, /id="hub-note-text"[^>]*minlength="1"[^>]*aria-label=/);
  const sidebarHtml = fs.readFileSync(path.join(root, "extension/sidebar.html"), "utf8");
  assert.match(sidebarHtml, /id="sb-search"[^>]*aria-label=/);
  assert.match(sidebarHtml, /id="sb-note-text"[^>]*minlength="1"[^>]*aria-label=/);
});

test("UX audit helpers: BYOK URL normalization, batch speaker rename, metadata recomputation & ordered-list exporters", async () => {
  // BYOK URL normalization
  assert.equal(normalizeByokBaseUrl("  api.openai.com/v1/ "), "https://api.openai.com/v1");
  assert.equal(normalizeByokBaseUrl("api.openai.com:443/v1/"), "https://api.openai.com:443/v1");
  assert.equal(normalizeByokBaseUrl("127.0.0.1:11434/"), "http://127.0.0.1:11434");
  assert.equal(normalizeByokBaseUrl("localhost:11434"), "http://localhost:11434");
  assert.equal(normalizeByokBaseUrl("https://api.deepseek.com/v1///"), "https://api.deepseek.com/v1");
  // Explicit insecure HTTP or javascript: MUST NOT be silently upgraded to https://
  assert.equal(normalizeByokBaseUrl("http://evil.example.com/v1"), "http://evil.example.com/v1");
  assert.equal(extractOriginPattern(normalizeByokBaseUrl("http://evil.example.com/v1")), null);
  assert.equal(extractOriginPattern(normalizeByokBaseUrl("javascript:alert(1)")), null);
  assert.equal(extractOriginPattern(normalizeByokBaseUrl("api.openai.com/v1")), "https://api.openai.com/*");
  assert.equal(extractOriginPattern(normalizeByokBaseUrl("127.0.0.1:11434")), "http://127.0.0.1/*");

  // Batch speaker rename & metadata recomputation
  const demo = createSampleMeetingBundle("en");
  const renamed = renameSpeakerInUtterances(demo.utterances, "maya lin (pm)", "Maya Lin (VP)");
  assert.ok(renamed.changed.length >= 2);
  assert.equal(
    renamed.utterances.some((u) => u.speaker === "Maya Lin (PM)"),
    false,
  );
  const recomputed = recomputeMeetingMetadata(demo.meeting, renamed.utterances);
  assert.ok(recomputed.participants.includes("Maya Lin (VP)"));
  assert.equal(recomputed.participants.includes("Maya Lin (PM)"), false);
  assert.equal(recomputed.utteranceCount, demo.utterances.length);

  // Ordered lists & H4 headings in HTML and DOCX summaries
  const listSummary = {
    id: "sum_ol",
    meetingId: demo.meeting.id,
    provider: "openai" as const,
    templateId: "executive" as const,
    markdown: "#### Next Steps\n1. Confirm release build\n2. Publish checksums",
    createdAt: Date.now(),
  };
  const html = exportInteractiveHtml({
    meeting: demo.meeting,
    utterances: demo.utterances,
    summary: listSummary,
  });
  assert.match(html, /<h4>Next Steps<\/h4>/);
  assert.match(html, /<ol>\s*<li>Confirm release build<\/li>\s*<li>Publish checksums<\/li>\s*<\/ol>/);
  assert.match(html, /id="mj-search"[^>]*aria-label=/);

  const docxBytes = await buildMeetingDocx({
    meeting: demo.meeting,
    utterances: demo.utterances,
    summary: listSummary,
  });
  const docXml = decodeUtf8((await readZipEntries(docxBytes)).get("word/document.xml")!);
  assert.match(docXml, /Next Steps/);
  assert.match(docXml, /1\. Confirm release build/);
});
