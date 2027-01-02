import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  analyzeMeetingOffline,
  buildByokPrompt,
  detectActionOwner,
  detectDeadline,
  extractKeyTopics,
  generateByokSummary,
  generateOfflineSummary,
  redactSecrets,
  testByokConnection,
} from "../src/ai/summarizer.js";
import {
  detectMeetingPlatform,
  extractCaptionsFromDocument,
  extractMeetingTitle,
  type DocumentLike,
  type QueryableNode,
} from "../src/content/platform-adapters.js";
import {
  CaptionMerger,
  computeTextOverlap,
  normalizeSpeakerName,
  stitchRollingCaption,
} from "../src/core/caption-merger.js";
import {
  createSampleMeetingBundle,
  parseTranscriptText,
} from "../src/core/transcript-parser.js";
import { buildMeetingDocx } from "../src/export/docx-exporter.js";
import { exportInteractiveHtml } from "../src/export/html-exporter.js";
import { exportMarkdown } from "../src/export/markdown-exporter.js";
import { exportSrt, exportVtt } from "../src/export/srt-vtt-exporter.js";
import { buildZip, decodeUtf8, readZipEntries } from "../src/export/zip-writer.js";
import { safeSlice, slugifyFilename } from "../src/shared/dom-safe.js";
import {
  extractMeetingRoute,
  extractOriginPattern,
  loadLanguagePreference,
  normalizeByokBaseUrl,
  openSidebarSync,
  requestOriginPermissionSync,
  sendRuntimeMessage,
  subscribeLanguagePreference,
  subscribeThemePreference,
} from "../src/shared/platform.js";
import {
  formatIsoDate,
  formatIsoTimestamp,
  type ByokSettings,
  type UtteranceRecord,
} from "../src/shared/types.js";
import {
  deleteMeetingCascade,
  isQuotaExceededError,
  openMeetingDb,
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

test("Audit Regression: CaptionMerger nodeKey truncation/recycle safety, NaN timestamps, and UTF-16 surrogate slicing", () => {
  const base = 1_750_000_000_000;
  const merger = new CaptionMerger({ meetingId: "mtg_nk", startedAt: base });

  merger.ingest({
    speaker: "Alice",
    text: "Enterprise clients want strictly local offline notes",
    timestampMs: base + 1000,
    nodeKey: "zoom-root:1",
  });

  // Stale truncated prefix on the SAME nodeKey must be ignored (never truncate full caption!)
  const staleTrunc = merger.ingest({
    speaker: "Alice",
    text: "Enterprise clients",
    timestampMs: base + 2000,
    nodeKey: "zoom-root:1",
  });
  assert.equal(staleTrunc.action, "ignored");
  assert.equal(
    merger.getUtterances()[0]!.text,
    "Enterprise clients want strictly local offline notes",
  );

  // Completely unrelated new sentence on recycled nodeKey / fallback container must APPEND, not overwrite!
  const newTurn = merger.ingest({
    speaker: "Alice",
    text: "Next topic is Q4 budget approval and hiring headcount",
    timestampMs: base + 4000,
    nodeKey: "zoom-root:1",
  });
  assert.equal(newTurn.action, "appended");
  assert.equal(merger.getUtteranceCount(), 2);

  // NaN startedAt & NaN appendManual timestampMs must never emit NaN relativeSec / timestampMs
  const nanMerger = new CaptionMerger({ meetingId: "mtg_nan", startedAt: Number.NaN });
  const ing = nanMerger.ingest({ speaker: "Bob", text: "Hello", timestampMs: Number.NaN });
  assert.ok(ing.utterance && Number.isFinite(ing.utterance.relativeSec) && Number.isFinite(ing.utterance.timestampMs));
  const man = nanMerger.appendManual("Bob", "Manual note", "none", Number.NaN);
  assert.ok(man && Number.isFinite(man.relativeSec) && Number.isFinite(man.timestampMs));

  // Surrogate-pair safe slicing never leaves an unpaired trailing high surrogate
  const emojiSpeaker = `${"A".repeat(79)}🚀extra`;
  const normalizedSpk = normalizeSpeakerName(emojiSpeaker);
  assert.equal(normalizedSpk.length, 79);
  assert.equal(/[\uD800-\uDBFF]$/.test(normalizedSpk), false);
  assert.equal(safeSlice("abc🚀", 4), "abc");

  // Two distinct emojis sharing UTF-16 high surrogate (\uD83D) must have 0 overlap
  assert.equal(computeTextOverlap("😀", "🚀"), 0);
});

test("Audit Regression: Transcript parser handles mid-line arrow text, and SRT/VTT/Markdown/HTML/DOCX/ZIP handle hostile edge cases", async () => {
  // Plain text mentioning "10:00 --> 11:00" mid-line must NOT be misclassified as SRT/VTT
  const plainWithArrow = "Alice: Meeting runs 10:00 --> 11:00 today.\nBob: Confirmed for the demo.";
  const parsedPlain = parseTranscriptText(plainWithArrow, { startedAt: Number.NaN });
  assert.equal(parsedPlain.utterances.length, 2);
  assert.equal(parsedPlain.utterances[0]!.speaker, "Alice");
  assert.equal(parsedPlain.utterances[1]!.speaker, "Bob");
  assert.equal(Number.isFinite(parsedPlain.meeting.startedAt), true);

  // SRT & WebVTT: identical/negative/NaN relativeSec produce monotonic non-overlapping positive cues,
  // and --> / <tag> / & in cue text or title never corrupt WebVTT or SRT syntax
  const now = 1_750_000_000_000;
  const hostileUtterances: UtteranceRecord[] = [
    {
      id: "u1",
      meetingId: "m1",
      speaker: "Alice --> PM",
      text: "Check <v0.1.0> & flow A --> B\n\nSecond paragraph",
      timestampMs: now,
      relativeSec: Number.NaN,
      tag: "none",
      pinned: false,
    },
    {
      id: "u2",
      meetingId: "m1",
      speaker: "All",
      text: "Same-second simultaneous turn",
      timestampMs: now + 100,
      relativeSec: 10,
      tag: "none",
      pinned: false,
    },
    {
      id: "u3",
      meetingId: "m1",
      speaker: "Bob",
      text: "Second simultaneous turn at 10s",
      timestampMs: now + 200,
      relativeSec: 10,
      tag: "none",
      pinned: false,
    },
    {
      id: "u4",
      meetingId: "m1",
      speaker: "Carol",
      text: "Backwards timestamp cue",
      timestampMs: now + 300,
      relativeSec: 5,
      tag: "none",
      pinned: false,
    },
  ];

  const srt = exportSrt(hostileUtterances);
  assert.equal(srt.includes("NaN"), false);
  // Only the 4 timing lines should contain "-->"
  const srtArrowLines = srt.split("\n").filter((l) => l.includes("-->"));
  assert.equal(srtArrowLines.length, 4);
  // Verify strictly non-overlapping monotonic cue ranges
  const parseTsMs = (s: string): number => {
    const m = /^(\d+):(\d{2}):(\d{2})[.,](\d{3})$/.exec(s.trim())!;
    return (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000 + Number(m[4]);
  };
  let prevEnd = -1;
  for (const line of srtArrowLines) {
    const [st, en] = line.split("-->");
    const stMs = parseTsMs(st!);
    const enMs = parseTsMs(en!);
    assert.ok(enMs > stMs, `Cue must have positive duration: ${line}`);
    assert.ok(stMs >= prevEnd, `Cue must not overlap prior cue (${stMs} < ${prevEnd}): ${line}`);
    prevEnd = enMs;
  }

  const vtt = exportVtt(hostileUtterances, "Phase 1 --> Phase 2");
  const vttLines = vtt.split("\n");
  assert.equal(vttLines[0]!.includes("-->"), false, "WEBVTT header must not contain -->");
  const vttArrowLines = vttLines.filter((l) => l.includes("-->"));
  assert.equal(vttArrowLines.length, 4, "Cue payloads must not contain bare -->");
  assert.match(vtt, /&lt;v0\.1\.0&gt; &amp; flow A --&gt; B/);
  // Round-trip VTT through parseTranscriptText preserves <v0.1.0> & A --> B losslessly!
  const roundTripped = parseTranscriptText(vtt);
  assert.equal(roundTripped.utterances.length, 4);
  assert.equal(roundTripped.utterances[0]!.text, "Check <v0.1.0> & flow A --> B Second paragraph");

  // Markdown YAML frontmatter replaces newlines & Unicode U+2028/U+2029 with spaces (no concatenation/injection)
  const md = exportMarkdown({
    meeting: {
      id: "m1",
      title: "Line1\nLine2\u2028---\u2029evil: true",
      platform: "manual",
      url: "",
      startedAt: now,
      endedAt: now + 60_000,
      language: "en",
      participants: ["Alice"],
      utteranceCount: hostileUtterances.length,
      wordCount: 20,
      tags: [],
      status: "ended",
    },
    utterances: hostileUtterances,
  });
  assert.match(md, /^---\ntitle: "Line1 Line2 --- evil: true"\n/);
  assert.equal(/[\u2028\u2029\u0085]/.test(md), false);

  // HTML exporter uses empty-string sentinel for "All Speakers" so speaker literally named "All" does not collide
  const html = exportInteractiveHtml({
    meeting: {
      id: "m1",
      title: "Speaker All Test",
      platform: "manual",
      url: "",
      startedAt: now,
      endedAt: now + 60_000,
      language: "en",
      participants: ["All", "Bob"],
      utteranceCount: hostileUtterances.length,
      wordCount: 20,
      tags: [],
      status: "ended",
    },
    utterances: hostileUtterances,
  });
  assert.match(html, /<option value="">All Speakers<\/option>/);
  assert.match(html, /<option value="all">All<\/option>/);

  // DOCX exporter preserves explicit newlines in utterance text via <w:br/>
  const docxBytes = await buildMeetingDocx({
    meeting: {
      id: "m1",
      title: "Multi-line Utterance",
      platform: "manual",
      url: "",
      startedAt: now,
      endedAt: now + 60_000,
      language: "en",
      participants: ["Alice"],
      utteranceCount: 1,
      wordCount: 4,
      tags: [],
      status: "ended",
    },
    utterances: [hostileUtterances[0]!],
  });
  const docXml = decodeUtf8((await readZipEntries(docxBytes)).get("word/document.xml")!);
  assert.match(docXml, /<w:br\/>/);

  // zip-writer handles Invalid Date mtime cleanly without producing 0/0 DOS date
  const zipBytes = await buildZip([{ path: "hello.txt", data: "hello", mtime: new Date(Number.NaN) }]);
  const zipView = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  assert.notEqual(zipView.getUint16(12, true), 0);
  const unzipped = await readZipEntries(zipBytes);
  assert.equal(decodeUtf8(unzipped.get("hello.txt")!), "hello");
});

test("Audit Regression: BYOK summarizer Gemini models/ prefix, timeout vs AbortError during res.text(), query key redaction & surrogate-safe truncation", async () => {
  const demo = createSampleMeetingBundle("en");
  const seenUrls: string[] = [];
  const geminiFetch = (async (input: string | URL | Request) => {
    seenUrls.push(String(input));
    return new Response(
      JSON.stringify({ candidates: [{ content: { parts: [{ text: "Gemini OK" }] } }] }),
      { status: 200 },
    );
  }) as typeof fetch;

  const out = await generateByokSummary(
    demo.meeting,
    demo.utterances,
    {
      provider: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "test-gemini-key-12345",
      model: "models/gemini-2.5-flash",
      templateId: "executive",
    },
    "en",
    geminiFetch,
  );
  assert.equal(out, "Gemini OK");
  assert.equal(
    seenUrls[0],
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
  );

  // Query-string secret redaction
  const redactedUrl = redactSecrets("Failed https://proxy.example.com/v1?key=secretXYZ999&token=tok_abc123");
  assert.equal(redactedUrl.includes("secretXYZ999"), false);
  assert.equal(redactedUrl.includes("tok_abc123"), false);

  // User abort during res.text() MUST reject with AbortError (never swallowed as "empty summary")
  const controller = new AbortController();
  const abortBodyFetch = (async () =>
    ({
      ok: true,
      status: 200,
      text: async () => {
        controller.abort();
        throw new Error("Body stream aborted");
      },
    }) as unknown as Response) as typeof fetch;
  await assert.rejects(
    () =>
      generateByokSummary(
        demo.meeting,
        demo.utterances,
        {
          provider: "openai",
          baseUrl: "https://api.openai.com/v1",
          apiKey: "sk-test-abort-9999",
          model: "gpt-4o-mini",
          templateId: "executive",
        },
        "en",
        abortBodyFetch,
        { signal: controller.signal },
      ),
    (err: Error) => err.name === "AbortError",
  );

  // Timeout MUST reject with clear timeout error (NOT AbortError)
  const slowTimeoutFetch = (async (_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        const e = new Error("aborted");
        e.name = "AbortError";
        reject(e);
      });
    })) as typeof fetch;
  await assert.rejects(
    () =>
      testByokConnection(
        {
          provider: "ollama",
          baseUrl: "http://127.0.0.1:11434",
          apiKey: "",
          model: "llama3.2",
          templateId: "executive",
        },
        slowTimeoutFetch,
        { timeoutMs: 25 },
      ),
    (err: Error) => /timed out/i.test(err.message) && err.name !== "AbortError",
  );

  // 48,000-char prompt truncation never splits a surrogate pair
  const bigUtterances: UtteranceRecord[] = [
    {
      id: "u_big",
      meetingId: demo.meeting.id,
      speaker: "Alice",
      text: "🚀".repeat(25_000),
      timestampMs: demo.meeting.startedAt,
      relativeSec: 0,
      tag: "none",
      pinned: false,
    },
  ];
  const prompt = buildByokPrompt(demo.meeting, bigUtterances, "executive", "en");
  const beforeMarker = prompt.user.split("\n...[truncated for context limit]")[0]!;
  assert.equal(/[\uD800-\uDBFF]$/.test(beforeMarker), false);
});

test("Audit Regression: Storage quota codes (22/1014), BOM/Infinity backups, strict-spec IDB deleteMeetingCascade & Zoom/Meet adapter edge cases", async () => {
  // Numeric DOMException quota codes (Chromium 22, Firefox 1014)
  assert.equal(isQuotaExceededError({ code: 22 }), true);
  assert.equal(isQuotaExceededError({ code: 1014 }), true);

  // UTF-8 BOM backup JSON & Infinity timestamp/relativeSec sanitization
  const demo = createSampleMeetingBundle("en");
  demo.meeting.startedAt = Number.POSITIVE_INFINITY;
  demo.meeting.endedAt = Number.POSITIVE_INFINITY;
  demo.utterances[0]!.relativeSec = Number.POSITIVE_INFINITY;
  const serialized = serializeMeetingBackup([demo]);
  const parsedBom = parseMeetingBackupJson(`\uFEFF${serialized}`);
  assert.equal(parsedBom.length, 1);
  assert.equal(Number.isFinite(parsedBom[0]!.meeting.startedAt), true);
  assert.equal(parsedBom[0]!.utterances[0]!.relativeSec, 0);

  // Strict W3C IDB transaction mock:
  // 1) open() throws synchronously on attempt 1 -> cachedDbPromise must NOT stay poisoned!
  // 2) deleteMeetingCascade executes all deletes synchronously inside onsuccess before auto-commit!
  const g = globalThis as Record<string, unknown>;
  const prevIdb = g.indexedDB;
  const prevKeyRange = g.IDBKeyRange;
  let openAttempts = 0;
  const deletedOps: string[] = [];
  const cleanupRef: { closeDb: () => void } = { closeDb: () => {} };

  g.IDBKeyRange = { only: (v: unknown) => ({ only: v }) };
  g.indexedDB = {
    open() {
      openAttempts++;
      if (openAttempts === 1) {
        throw new Error("Transient SecurityError");
      }
      const req: Record<string, unknown> = {};
      queueMicrotask(() => {
        const fakeDb = {
          onversionchange: null as (() => void) | null,
          onclose: null as (() => void) | null,
          close() {},
          transaction() {
            let active = true;
            let pending = 0;
            const tx: Record<string, unknown> = {
              oncomplete: null,
              onerror: null,
              onabort: null,
              error: null,
              objectStore(storeName: string) {
                const ensureActive = () => {
                  if (!active) {
                    throw new Error("TransactionInactiveError");
                  }
                };
                return {
                  delete(key: unknown) {
                    ensureActive();
                    deletedOps.push(`${storeName}:${String(key)}`);
                    pending++;
                    queueMicrotask(() => {
                      pending--;
                      if (pending === 0) {
                        active = false;
                        (tx.oncomplete as (() => void) | null)?.();
                      }
                    });
                    return {};
                  },
                  index() {
                    return {
                      getAllKeys() {
                        ensureActive();
                        const r: Record<string, unknown> = {
                          result: storeName === "utterances" ? ["u1", "u2"] : ["s1"],
                          onsuccess: null,
                        };
                        pending++;
                        queueMicrotask(() => {
                          active = true;
                          (r.onsuccess as (() => void) | null)?.();
                          pending--;
                          // Strict W3C rule: transaction goes inactive immediately once onsuccess returns!
                          active = false;
                          if (pending === 0) {
                            (tx.oncomplete as (() => void) | null)?.();
                          }
                        });
                        return r;
                      },
                    };
                  },
                };
              },
            };
            // Mark transaction inactive after the synchronous dispatch turn
            queueMicrotask(() => {
              if (pending === 0) active = false;
            });
            return tx;
          },
        };
        cleanupRef.closeDb = () => fakeDb.onclose?.();
        req.result = fakeDb;
        (req.onsuccess as (() => void) | null)?.();
      });
      return req;
    },
  };

  try {
    await assert.rejects(() => openMeetingDb(), /Transient SecurityError/);
    await deleteMeetingCascade("mtg_42");
    assert.deepEqual(deletedOps, ["meetings:mtg_42", "utterances:u1", "utterances:u2", "summaries:s1"]);
  } finally {
    cleanupRef.closeDb();
    if (prevIdb === undefined) delete g.indexedDB;
    else g.indexedDB = prevIdb;
    if (prevKeyRange === undefined) delete g.IDBKeyRange;
    else g.IDBKeyRange = prevKeyRange;
  }

  // Zoom adapter: nested <span> inside speakerEl must NOT shadow the actual caption <span>!
  const innerSpeakerSpan: QueryableNode = {
    textContent: "Alice Chen",
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const speakerDiv: QueryableNode = {
    textContent: "Alice Chen",
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: (other: unknown) => other === innerSpeakerSpan,
  };
  const captionSpan: QueryableNode = {
    textContent: "Let's finalize the budget on Thursday.",
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const zoomItem: QueryableNode = {
    textContent: "Alice Chen Let's finalize the budget on Thursday.",
    getAttribute: (n) => (n === "id" ? "z_nested" : null),
    querySelector: (sel) => (sel === '[class*="speaker" i]' ? speakerDiv : null),
    querySelectorAll: (sel) => (sel === "span" ? [innerSpeakerSpan, captionSpan] : []),
  };
  const zoomDoc: DocumentLike = {
    textContent: "",
    querySelector: (sel) =>
      sel === ".live-transcription-subtitle__box"
        ? {
            textContent: "",
            querySelector: () => null,
            querySelectorAll: (s) => (s === ".live-transcription-subtitle__item" ? [zoomItem] : []),
          }
        : null,
    querySelectorAll: () => [],
  };
  const zoomRes = extractCaptionsFromDocument("zoom-web", zoomDoc);
  assert.equal(zoomRes.captions.length, 1);
  assert.equal(zoomRes.captions[0]!.speaker, "Alice Chen");
  assert.equal(zoomRes.captions[0]!.text, "Let's finalize the budget on Thursday.");

  // Google Meet adapter: deduplicates nested [data-sender-name] blocks & strips leading colon in fallback
  const innerSender: QueryableNode = {
    textContent: "Alice:",
    getAttribute: (n) => (n === "data-sender-name" ? "Alice" : null),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const outerBlock: QueryableNode = {
    textContent: "Alice: Ship the build today.",
    getAttribute: (n) => (n === "data-sender-name" ? "Alice" : null),
    querySelector: (sel) => (sel === "[data-sender-name]" ? innerSender : null),
    querySelectorAll: () => [],
    contains: (other: unknown) => other === innerSender,
  };
  const meetDoc: DocumentLike = {
    textContent: "",
    querySelector: (sel) =>
      sel === '[role="region"][aria-label*="Caption" i]'
        ? {
            textContent: "",
            querySelector: () => null,
            querySelectorAll: (s) => (s === "[data-sender-name]" ? [outerBlock, innerSender] : []),
          }
        : null,
    querySelectorAll: () => [],
  };
  const meetRes = extractCaptionsFromDocument("google-meet", meetDoc);
  assert.equal(meetRes.captions.length, 1);
  assert.equal(meetRes.captions[0]!.speaker, "Alice");
  assert.equal(meetRes.captions[0]!.text, "Ship the build today.");

  // openSidebarSync catches synchronous throws gracefully & subscriptions return unsubscribe cleanups
  const prevBrowser = g.browser;
  g.browser = {
    sidebarAction: {
      open() {
        throw new Error("Gesture expired");
      },
    },
  };
  try {
    assert.deepEqual(openSidebarSync(), { invoked: false });
  } finally {
    if (prevBrowser === undefined) delete g.browser;
    else g.browser = prevBrowser;
  }
  const unsubLang = subscribeLanguagePreference(() => {});
  const unsubTheme = subscribeThemePreference(() => {});
  assert.equal(typeof unsubLang, "function");
  assert.equal(typeof unsubTheme, "function");
  unsubLang();
  unsubTheme();
});

test("Audit Regression: MV3 background storage.session isolation, multi-tab lock, safeSendResponse & UI race guards", () => {
  const bgSrc = fs.readFileSync(path.join(root, "src/background/background.ts"), "utf8");
  assert.match(bgSrc, /const safeSendResponse =/);
  assert.match(bgSrc, /savedToSession = true/);
  assert.match(bgSrc, /Another tab owns the active session/);

  const obsSrc = fs.readFileSync(path.join(root, "src/content/caption-observer.ts"), "utf8");
  assert.match(obsSrc, /extension context invalidated/i);
  assert.match(obsSrc, /reqRouteSeq === routeSeq/);
  assert.match(obsSrc, /function teardown\(\): void/);

  const hubSrc = fs.readFileSync(path.join(root, "src/ui/hub.ts"), "utf8");
  assert.match(hubSrc, /let isCreatingNew = false;/);
  assert.match(hubSrc, /let isLoadingDemo = false;/);
  assert.match(hubSrc, /let isSubmittingNote = false;/);
  assert.match(hubSrc, /let isExportingDocx = false;/);
  assert.match(hubSrc, /const stillExists = await getMeeting\(bundle\.meeting\.id\)/);

  const sbSrc = fs.readFileSync(path.join(root, "src/ui/sidebar.ts"), "utf8");
  assert.match(sbSrc, /let refreshSeq = 0;/);
  assert.match(sbSrc, /let isSubmittingNote = false;/);

  const popSrc = fs.readFileSync(path.join(root, "src/ui/popup.ts"), "utf8");
  assert.match(popSrc, /let refreshSeq = 0;/);
  assert.match(popSrc, /let isLoadingDemo = false;/);
});

test("Audit Round-2: BYOK Gemini thought filtering, OpenAI/Anthropic blocks, query-string URLs, pre-aborted AbortSignal & offline ReDoS/emoji safety", async () => {
  const demo = createSampleMeetingBundle("en");
  const seenUrls: string[] = [];

  // 1. Gemini thinking parts (`thought: true`) MUST be excluded from summary output,
  //    and baseUrl ending in `/models/` must NOT produce `/models/models/...`
  const geminiThinkingFetch = (async (input: string | URL | Request) => {
    seenUrls.push(String(input));
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                { text: "Internal chain of thought that must NOT leak", thought: true },
                { text: "## Final Gemini Summary" },
                { text: "- Shipped cleanly" },
              ],
            },
          },
        ],
      }),
      { status: 200 },
    );
  }) as typeof fetch;
  const geminiOut = await generateByokSummary(
    demo.meeting,
    demo.utterances,
    {
      provider: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/models/",
      apiKey: "test-gemini-key-9999",
      model: "gemini-2.5-flash",
      templateId: "executive",
    },
    "en",
    geminiThinkingFetch,
  );
  assert.equal(geminiOut, "## Final Gemini Summary\n- Shipped cleanly");
  assert.equal(
    seenUrls[0],
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
  );

  // 2. OpenAI-compatible array content excludes thinking/reasoning blocks & preserves query-string URLs (Azure OpenAI)
  const azureFetch = (async (input: string | URL | Request) => {
    seenUrls.push(String(input));
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: [
                { type: "thinking", text: "secret reasoning" },
                { type: "reasoning", text: "hidden thoughts" },
                { type: "text", text: "## Azure Summary" },
                { type: "output_text", text: "- Approved" },
              ],
            },
          },
        ],
      }),
      { status: 200 },
    );
  }) as typeof fetch;
  const azureUrl =
    "https://myres.openai.azure.com/openai/deployments/gpt4/chat/completions?api-version=2024-02-01";
  const azureOut = await generateByokSummary(
    demo.meeting,
    demo.utterances,
    {
      provider: "openai",
      baseUrl: azureUrl,
      apiKey: "sk-azure-test-12345",
      model: "gpt4",
      templateId: "executive",
    },
    "en",
    azureFetch,
  );
  assert.equal(azureOut, "## Azure Summary\n- Approved");
  assert.equal(seenUrls[1], azureUrl);

  // 3. Anthropic multi-block content excludes thinking blocks & Ollama `/api/` avoids `/api/api/chat`
  const anthropicFetch = (async () =>
    new Response(
      JSON.stringify({
        content: [
          { type: "thinking", thinking: "internal thought" },
          { type: "text", text: "Line A" },
          { type: "text", text: "Line B" },
        ],
      }),
      { status: 200 },
    )) as typeof fetch;
  const claudeOut = await generateByokSummary(
    demo.meeting,
    demo.utterances,
    {
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com/v1/",
      apiKey: "sk-ant-test-12345",
      model: "claude-3-5-sonnet-latest",
      templateId: "executive",
    },
    "en",
    anthropicFetch,
  );
  assert.equal(claudeOut, "Line A\nLine B");

  const ollamaFetch = (async (input: string | URL | Request) => {
    seenUrls.push(String(input));
    return new Response(JSON.stringify({ message: { content: "Ollama OK" } }), { status: 200 });
  }) as typeof fetch;
  await generateByokSummary(
    demo.meeting,
    demo.utterances,
    {
      provider: "ollama",
      baseUrl: "http://127.0.0.1:11434/api/",
      apiKey: "",
      model: "llama3.2",
      templateId: "executive",
    },
    "en",
    ollamaFetch,
  );
  assert.equal(seenUrls[2], "http://127.0.0.1:11434/api/chat");

  // 4. Pre-aborted AbortSignal MUST short-circuit with AbortError without invoking fetch
  const preAborted = new AbortController();
  preAborted.abort();
  let fetchCalled = 0;
  const spyFetch = (async () => {
    fetchCalled++;
    return new Response(JSON.stringify({ message: { content: "Should not run" } }), { status: 200 });
  }) as typeof fetch;
  await assert.rejects(
    () =>
      testByokConnection(
        {
          provider: "ollama",
          baseUrl: "http://127.0.0.1:11434",
          apiKey: "",
          model: "llama3.2",
          templateId: "executive",
        },
        spyFetch,
        { signal: preAborted.signal },
      ),
    (err: Error) => err.name === "AbortError",
  );
  assert.equal(fetchCalled, 0, "fetch must NOT be called when signal is already aborted");

  // 5. Linear-time EN_OWNER_ASSIGN_RE (zero ReDoS on 40k spaces) + strict separator check
  const start = Date.now();
  const hugeSpaceUtt: UtteranceRecord = {
    id: "u_redos",
    meetingId: "m1",
    speaker: "FallbackSpk",
    text: `owner${" ".repeat(40_000)}!`,
    timestampMs: Date.now(),
    relativeSec: 0,
    tag: "none",
    pinned: false,
  };
  assert.equal(detectActionOwner(hugeSpaceUtt), "FallbackSpk");
  assert.ok(Date.now() - start < 250, "EN_OWNER_ASSIGN_RE must run in linear time without ReDoS");
  assert.equal(
    detectActionOwner({ ...hugeSpaceUtt, text: "This was assigned toBob yesterday" }),
    "FallbackSpk",
  );
  assert.equal(
    detectActionOwner({ ...hugeSpaceUtt, text: "Assigned to Alice Chen by Friday" }),
    "Alice Chen",
  );
  assert.equal(
    detectActionOwner({ ...hugeSpaceUtt, text: "Owner: Bob Smith will review" }),
    "Bob Smith",
  );
  assert.equal(
    detectActionOwner({ ...hugeSpaceUtt, text: "The owner will review this tomorrow" }),
    "FallbackSpk",
  );

  // 6. Pure-emoji transcript summarizes cleanly without NaN
  const emojiUtt: UtteranceRecord = {
    id: "u_emoji",
    meetingId: demo.meeting.id,
    speaker: "🎉",
    text: "👍👍👍",
    timestampMs: demo.meeting.startedAt,
    relativeSec: 0,
    tag: "none",
    pinned: false,
  };
  const emojiSummary = generateOfflineSummary(demo.meeting, [emojiUtt], "executive", "en");
  assert.equal(emojiSummary.includes("NaN"), false);
  assert.match(emojiSummary, /100\.0%/);
});

test("Audit Round-2: Teams/Zoom nested BEM dedupe, URL/time parseColonCaption guards & plain-text angle-bracket preservation", () => {
  // 1. Teams Fluent UI v9 BEM nested elements (`fui-ChatMessage__author` / `fui-ChatMessage__body`)
  const authorNode: QueryableNode = {
    textContent: "Alice",
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const bodyNode: QueryableNode = {
    textContent: "Let's ship v0.2 today.",
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const teamsOuter: QueryableNode = {
    textContent: "Alice Let's ship v0.2 today.",
    getAttribute: (n) => (n === "data-message-id" ? "tm_1" : null),
    querySelector: (sel) => (sel === '[class*="author" i]' ? authorNode : null),
    querySelectorAll: () => [],
    contains: (other: unknown) => other === authorNode || other === bodyNode,
  };
  const teamsDoc: DocumentLike = {
    textContent: "",
    querySelector: (sel) =>
      sel === '[data-tid="closed-captions-renderer"]'
        ? {
            textContent: "",
            querySelector: () => null,
            querySelectorAll: (s) =>
              s === '[class*="fui-ChatMessage"]' ? [teamsOuter, authorNode, bodyNode] : [],
          }
        : null,
    querySelectorAll: () => [],
  };
  const teamsRes = extractCaptionsFromDocument("microsoft-teams", teamsDoc);
  assert.equal(teamsRes.captions.length, 1);
  assert.equal(teamsRes.captions[0]!.speaker, "Alice");
  assert.equal(teamsRes.captions[0]!.text, "Let's ship v0.2 today.");

  // 2. Zoom fallback container with URL or clock time must NOT extract "https" / "10" as speaker
  const makeZoomFallbackDoc = (text: string): DocumentLike => ({
    textContent: "",
    querySelector: (sel) =>
      sel === ".live-transcription-subtitle__box"
        ? {
            textContent: text,
            querySelector: () => null,
            querySelectorAll: () => [],
          }
        : null,
    querySelectorAll: () => [],
  });
  const urlZoom = extractCaptionsFromDocument(
    "zoom-web",
    makeZoomFallbackDoc("https://meet.google.com/abc-defg-hij"),
  );
  assert.equal(urlZoom.captions[0]!.speaker, "Speaker");
  assert.equal(urlZoom.captions[0]!.text, "https://meet.google.com/abc-defg-hij");

  const clockZoom = extractCaptionsFromDocument(
    "zoom-web",
    makeZoomFallbackDoc("At 10:30 we start the demo"),
  );
  assert.equal(clockZoom.captions[0]!.speaker, "Speaker");
  assert.equal(clockZoom.captions[0]!.text, "At 10:30 we start the demo");

  const longSentenceZoom = extractCaptionsFromDocument(
    "zoom-web",
    makeZoomFallbackDoc("Quick update on Q3 launch plan: ship Thursday"),
  );
  assert.equal(longSentenceZoom.captions[0]!.speaker, "Speaker");

  // 3. Plain-text transcript preserves <email>, Array<string>, <v0.2.0> and does NOT misparse URLs/times
  const plainTxt = [
    "Alice: Email <bob@company.com> about Array<string> and <v0.2.0> release.",
    "Visit https://example.com/docs for details.",
    "At 10:30 we review ratio 16:9 layout.",
  ].join("\n");
  const parsedPlain = parseTranscriptText(plainTxt);
  assert.equal(parsedPlain.utterances.length, 3);
  assert.equal(parsedPlain.utterances[0]!.speaker, "Alice");
  assert.equal(
    parsedPlain.utterances[0]!.text,
    "Email <bob@company.com> about Array<string> and <v0.2.0> release.",
  );
  assert.equal(parsedPlain.utterances[1]!.speaker, "Speaker");
  assert.equal(parsedPlain.utterances[1]!.text, "Visit https://example.com/docs for details.");
  assert.equal(parsedPlain.utterances[2]!.speaker, "Speaker");
  assert.equal(parsedPlain.utterances[2]!.text, "At 10:30 we review ratio 16:9 layout.");
});

test("Audit Round-2: Case-insensitive speaker merge, ended-meeting manual relativeSec, Markdown single-line lists & Hub/Background guards", () => {
  const now = 1_750_000_000_000;
  const utterances: UtteranceRecord[] = [
    {
      id: "u1",
      meetingId: "m1",
      speaker: "Alice",
      text: "First line\n\nSecond paragraph",
      timestampMs: now,
      relativeSec: 5,
      tag: "action",
      pinned: false,
    },
    {
      id: "u2",
      meetingId: "m1",
      speaker: "Bob",
      text: "Second line",
      timestampMs: now + 5_000,
      relativeSec: 10,
      tag: "none",
      pinned: false,
    },
  ];

  // No-op self-rename produces 0 changed records
  const noop = renameSpeakerInUtterances(utterances, "Alice", "Alice");
  assert.equal(noop.changed.length, 0);

  // Renaming "Alice" to "bob" merges with existing "Bob" case-insensitively with zero split duplicates
  const merged = renameSpeakerInUtterances(utterances, "Alice", "bob");
  assert.equal(merged.changed.length, 2);
  assert.ok(merged.utterances.every((u) => u.speaker === "bob"));
  const meta = recomputeMeetingMetadata(
    {
      id: "m1",
      title: "Merge Test",
      platform: "manual",
      url: "",
      startedAt: now,
      endedAt: now + 60_000,
      language: "en",
      participants: ["Alice", "Bob"],
      utteranceCount: 2,
      wordCount: 5,
      tags: [],
      status: "ended",
    },
    merged.utterances,
  );
  assert.deepEqual(meta.participants, ["bob"]);

  // Markdown exporter keeps multi-line utterance on a single list line and dedupes participants case-insensitively
  const md = exportMarkdown({
    meeting: { ...meta, participants: ["Alice", "alice", "Bob"] },
    utterances,
  });
  assert.match(md, /participants: \["Alice", "Bob"\]/);
  assert.match(md, /- `\[00:05\]` \*\*Alice\*\* \[✅ Action\]: First line Second paragraph/);

  // CaptionMerger.appendManual respects explicit relativeSecOverride for ended meetings (no 720h explosion)
  const oldStartedAt = now - 30 * 24 * 3600 * 1000; // 30 days ago
  const merger = new CaptionMerger({
    meetingId: "m_old",
    startedAt: oldStartedAt,
    initialUtterances: [{ ...utterances[0]!, meetingId: "m_old", relativeSec: 405 }],
  });
  const added = merger.appendManual("You", "Follow-up note", "none", now, 415);
  assert.ok(added);
  assert.equal(added.relativeSec, 415);

  // Verify background.ts & hub.ts Round-2 guard invariants
  const bgSrc = fs.readFileSync(path.join(root, "src/background/background.ts"), "utf8");
  assert.match(bgSrc, /if \(!normalizeCaptionText\(msg\.text\)\)/);
  assert.match(bgSrc, /if \(!isLiveMeeting && meeting\.status === "ended"\)/);
  assert.match(bgSrc, /st\.status !== "idle" && \(st\.tabId === senderTabId/);

  const hubSrc = fs.readFileSync(path.join(root, "src/ui/hub.ts"), "utf8");
  assert.match(hubSrc, /let titleBoundMeetingId: string \| null = null;/);
  assert.match(hubSrc, /titleBoundMeetingId !== targetBundle\.meeting\.id/);
  assert.match(hubSrc, /function canReuseSavedByokKey\(/);
});

test("Final Sign-Off Regression: offline summary prioritizes explicit user tags under 40-item cap & single-pass bilingual", () => {
  const now = 1_760_000_000_000;
  const utterances: UtteranceRecord[] = [];

  // 60 heuristic auto-detected lines (tag: "none") BEFORE the user's manually tagged wrap-up items
  for (let i = 0; i < 60; i++) {
    utterances.push({
      id: `utt_auto_${i}`,
      meetingId: "mtg_cap_prio",
      speaker: i % 2 === 0 ? "Alice" : "Bob",
      text: `Auto line ${i}: We decided step ${i}. I will update doc ${i} tomorrow. Should we check ${i}?`,
      timestampMs: now + i * 2000,
      relativeSec: i * 2,
      tag: "none",
      pinned: false,
    });
  }

  // Late manually user-tagged lines (beyond index 40!) MUST NOT be dropped behind heuristic matches
  utterances.push(
    {
      id: "utt_user_decision",
      meetingId: "mtg_cap_prio",
      speaker: "Carol",
      text: "CRITICAL_USER_DECISION: Freeze release branch at 18:00 UTC.",
      timestampMs: now + 500_000,
      relativeSec: 500,
      tag: "decision",
      pinned: false,
    },
    {
      id: "utt_user_action",
      meetingId: "mtg_cap_prio",
      speaker: "Dave",
      text: "CRITICAL_USER_ACTION: Sign final checksums before Friday.",
      timestampMs: now + 502_000,
      relativeSec: 502,
      tag: "action",
      pinned: false,
    },
    {
      id: "utt_user_question",
      meetingId: "mtg_cap_prio",
      speaker: "Eve",
      text: "CRITICAL_USER_QUESTION: Confirm enterprise SSO rollout date.",
      timestampMs: now + 504_000,
      relativeSec: 504,
      tag: "question",
      pinned: false,
    },
  );

  const meeting = {
    id: "mtg_cap_prio",
    title: "Long Review With Late User Tags",
    platform: "google-meet" as const,
    url: "",
    startedAt: now,
    endedAt: now + 600_000,
    language: "en" as const,
    participants: ["Alice", "Bob", "Carol", "Dave", "Eve"],
    utteranceCount: utterances.length,
    wordCount: 1200,
    tags: [],
    status: "ended" as const,
  };

  const execEn = generateOfflineSummary(meeting, utterances, "executive", "en");
  assert.match(execEn, /CRITICAL_USER_DECISION/);
  assert.match(execEn, /CRITICAL_USER_ACTION/);
  assert.match(execEn, /CRITICAL_USER_QUESTION/);
  assert.match(execEn, /and 21 more items/);

  const emailZh = generateOfflineSummary(meeting, utterances, "followup-email", "zh-CN");
  assert.match(emailZh, /CRITICAL_USER_DECISION/);
  assert.match(emailZh, /CRITICAL_USER_ACTION/);
  assert.match(emailZh, /CRITICAL_USER_QUESTION/);
  assert.match(emailZh, /另有 21 条匹配项/);

  const bilingual = generateOfflineSummary(meeting, utterances, "bilingual", "en");
  assert.match(bilingual, /## Key Decisions[\s\S]*CRITICAL_USER_DECISION/);
  assert.match(bilingual, /## 已定决策[\s\S]*CRITICAL_USER_DECISION/);
  assert.match(bilingual, /## Action Items & Owners[\s\S]*CRITICAL_USER_ACTION/);
  assert.match(bilingual, /## 行动项与待办清单[\s\S]*CRITICAL_USER_ACTION/);
  assert.ok(bilingual.length < 40_000, `Bilingual capped summary too large: ${bilingual.length}`);

  // Verify final sign-off structural invariants in hub, sidebar, background, and caption-observer
  const hubSrc = fs.readFileSync(path.join(root, "src/ui/hub.ts"), "utf8");
  assert.match(hubSrc, /revealUtteranceId/);
  assert.match(hubSrc, /hubRevealedTailIds/);
  assert.match(hubSrc, /function cancelUttSearchDebounce\(\): void/);
  assert.match(hubSrc, /function cancelMeetingSearchDebounce\(\): void/);

  const sbSrc = fs.readFileSync(path.join(root, "src/ui/sidebar.ts"), "utf8");
  assert.match(sbSrc, /const switchedMeeting = nextMeetingId !== prevMeetingId;/);
  assert.match(sbSrc, /preserveBottomAnchor/);
  assert.match(sbSrc, /function cancelSidebarSearchDebounce\(\): void/);

  const bgSrc = fs.readFileSync(path.join(root, "src/background/background.ts"), "utf8");
  assert.equal(bgSrc.includes('endsWith("Call")'), false, "Must not overwrite custom titles ending in Call");
  assert.match(bgSrc, /existing\.title === "Zoom Meeting"/);
  assert.match(bgSrc, /if \(activeMerger === merger\) activeMerger = null;/);

  const obsSrc = fs.readFileSync(path.join(root, "src/content/caption-observer.ts"), "utf8");
  assert.match(obsSrc, /else if \(res\?\.ok\)/);
});

test("Chrome MV3 Audit Regression: undefined sendRuntimeMessage fails safely, rejected permission resolves false & content script skips host localStorage", async () => {
  const g = globalThis as Record<string, unknown>;
  const prevBrowser = g.browser;
  const prevChrome = g.chrome;
  const prevLs = g.localStorage;
  const prevWin = g.window;

  let lsReads = 0;
  let winListeners = 0;

  try {
    // 1. sendRuntimeMessage MUST treat undefined/null responses as failure (never fake ok:true)
    g.browser = {
      runtime: {
        sendMessage: async () => undefined,
      },
      permissions: {
        request: () => Promise.reject(new Error("Host permission rejected by browser policy")),
      },
      storage: {
        local: {
          get: async () => ({}),
        },
        onChanged: {
          addListener() {},
          removeListener() {},
        },
      },
    };
    delete g.chrome;

    const undefRes = await sendRuntimeMessage({ type: "MUTEJOT_GET_ACTIVE_STATE" });
    assert.equal(undefRes.ok, false, "undefined IPC response must never return ok:true");
    assert.ok(undefRes.error && undefRes.error.length > 0);

    // 2. requestOriginPermissionSync MUST gracefully resolve false when permissions.request rejects
    const permGranted = await requestOriginPermissionSync("https://api.openai.com/*");
    assert.equal(permGranted, false, "rejected permissions.request must resolve to false");

    // 3. loadLanguagePreference(..., false) & subscribeLanguagePreference(..., false) never touch host localStorage
    g.localStorage = {
      getItem() {
        lsReads++;
        return "zh-CN";
      },
    };
    g.window = {
      addEventListener() {
        winListeners++;
      },
      removeEventListener() {},
    };
    const resolvedLang = await loadLanguagePreference("en", false);
    assert.equal(resolvedLang, "en");
    assert.equal(lsReads, 0, "content script must NOT read host window.localStorage");
    const unsub = subscribeLanguagePreference(() => {}, false);
    unsub();
    assert.equal(winListeners, 0, "content script must NOT attach storage listener to host window");

    // Structural verification in caption-observer.ts and background.ts extension-tab control guard
    const obsSrc = fs.readFileSync(path.join(root, "src/content/caption-observer.ts"), "utf8");
    assert.match(obsSrc, /loadLanguagePreference\(lang,\s*false\)/);
    assert.match(obsSrc, /subscribeLanguagePreference\([\s\S]*?,\s*false\)/);

    const bgSrc = fs.readFileSync(path.join(root, "src/background/background.ts"), "utf8");
    assert.match(bgSrc, /const isExtensionPageSender =/);
    assert.match(bgSrc, /handleToggleCapture\(message\.action,\s*controlSenderTabId\)/);
    assert.match(bgSrc, /handleQuickTag\(message\.tag,\s*controlSenderTabId\)/);
  } finally {
    if (prevBrowser === undefined) delete g.browser;
    else g.browser = prevBrowser;
    if (prevChrome === undefined) delete g.chrome;
    else g.chrome = prevChrome;
    if (prevLs === undefined) delete g.localStorage;
    else g.localStorage = prevLs;
    if (prevWin === undefined) delete g.window;
    else g.window = prevWin;
  }
});

test("GitHub Benchmark Alignment: teams.cloud.microsoft, 2026 Teams redesign, Zoom #webclient iframe/panel/initials, Meet locale-agnostic & rolling-window stitching", () => {
  // 1. New Teams domain `teams.cloud.microsoft` recognized & present in built manifests
  assert.equal(detectMeetingPlatform("https://teams.cloud.microsoft/v2/"), "microsoft-teams");
  const baseManifest = JSON.parse(
    fs.readFileSync(path.join(root, "extension/manifest.base.json"), "utf8"),
  ) as { host_permissions: string[]; content_scripts: Array<{ matches: string[] }> };
  assert.ok(baseManifest.host_permissions.includes("https://teams.cloud.microsoft/*"));
  assert.ok(baseManifest.content_scripts[0]!.matches.includes("https://teams.cloud.microsoft/*"));

  // 2. 2026 Teams Redesign (`closed-caption-renderer-wrapper` + `.fui-ChatMessageCompact`) + `h2[data-tid="chat-title"]`
  const tAuthor: QueryableNode = { textContent: "Dana Lin", querySelector: () => null, querySelectorAll: () => [] };
  const tText: QueryableNode = { textContent: "Confirmed Teams v2 wrapper works.", querySelector: () => null, querySelectorAll: () => [] };
  const tItem: QueryableNode = {
    textContent: "Dana Lin Confirmed Teams v2 wrapper works.",
    getAttribute: (n) => (n === "id" ? "t2026_1" : null),
    querySelector: (s) => (s === '[data-tid="author"]' ? tAuthor : s === '[data-tid="closed-caption-text"]' ? tText : null),
    querySelectorAll: () => [],
  };
  const teams2026Doc: DocumentLike = {
    title: "Microsoft Teams",
    textContent: "",
    querySelector: (s) => {
      if (s === 'h2[data-tid="chat-title"] span') return { textContent: "Q1 Architecture Review", querySelector: () => null, querySelectorAll: () => [] };
      if (s === '[data-tid="closed-caption-renderer-wrapper"]') {
        return { textContent: "", querySelector: () => null, querySelectorAll: (q) => (q === ".fui-ChatMessageCompact" ? [tItem] : []) };
      }
      return null;
    },
    querySelectorAll: () => [],
  };
  assert.equal(extractMeetingTitle("microsoft-teams", teams2026Doc), "Q1 Architecture Review");
  const tRes = extractCaptionsFromDocument("microsoft-teams", teams2026Doc);
  assert.equal(tRes.captions.length, 1);
  assert.equal(tRes.captions[0]!.speaker, "Dana Lin");
  assert.equal(tRes.captions[0]!.text, "Confirmed Teams v2 wrapper works.");

  // 3. Zoom `#webclient` same-origin iframe + 2026 initials bubble (`<span>DS</span>`)
  const zoomTextNode: QueryableNode = {
    textContent: "Rolling captions inside Zoom webclient iframe.",
    tagName: "SPAN",
    getAttribute: (n) => (n === "id" ? "z_item_1" : null),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const zoomInitials: QueryableNode = {
    textContent: "DS",
    tagName: "SPAN",
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const zoomSubBox: QueryableNode = {
    textContent: "DS Rolling captions inside Zoom webclient iframe.",
    children: [zoomInitials, zoomTextNode],
    querySelector: (s) => (s === "#live-transcription-subtitle" ? zoomSubBox : null),
    querySelectorAll: (s) => (s === ".live-transcription-subtitle__item" ? [zoomTextNode] : []),
  };
  const innerZoomDoc: DocumentLike = {
    textContent: "",
    querySelector: (s) => (s === ".live-transcription-subtitle__box" ? zoomSubBox : null),
    querySelectorAll: () => [],
  };
  const outerZoomDoc: DocumentLike = {
    textContent: "",
    querySelector: (s) =>
      s === "#webclient"
        ? { textContent: "", contentDocument: innerZoomDoc, querySelector: () => null, querySelectorAll: () => [] }
        : null,
    querySelectorAll: () => [],
  };
  const zRes = extractCaptionsFromDocument("zoom-web", outerZoomDoc);
  assert.equal(zRes.containerFound, true);
  assert.equal(zRes.captions.length, 1);
  assert.equal(zRes.captions[0]!.speaker, "DS");
  assert.equal(zRes.captions[0]!.text, "Rolling captions inside Zoom webclient iframe.");

  // 4. Google Meet locale-agnostic `div[role="region"][tabindex="0"]`, `.u6vdEc` title & system-status filtering
  const spkEl: QueryableNode = { textContent: "Kenji", querySelector: () => null, querySelectorAll: () => [] };
  const speechEl: QueryableNode = { textContent: "Ship the localized build tomorrow.", querySelector: () => null, querySelectorAll: () => [] };
  const meetBlock: QueryableNode = {
    textContent: "Kenji Ship the localized build tomorrow.",
    lastElementChild: speechEl,
    querySelector: (s) => (s === ".NWpY1d" ? spkEl : null),
    querySelectorAll: () => [],
  };
  const sysBlock: QueryableNode = {
    textContent: "Kenji turned on live transcription",
    lastElementChild: { textContent: "Kenji turned on live transcription", querySelector: () => null, querySelectorAll: () => [] },
    querySelector: (s) => (s === ".NWpY1d" ? spkEl : null),
    querySelectorAll: () => [],
  };
  const meetLocaleDoc: DocumentLike = {
    title: "Meet - abc-defg-hij",
    textContent: "",
    querySelector: (s) => {
      if (s === ".u6vdEc") return { textContent: "APAC Weekly Sync", querySelector: () => null, querySelectorAll: () => [] };
      if (s === 'div[role="region"][tabindex="0"]') {
        return { textContent: "", querySelector: () => null, querySelectorAll: (q) => (q === ".nMcdL" ? [sysBlock, meetBlock] : []) };
      }
      return null;
    },
    querySelectorAll: () => [],
  };
  assert.equal(extractMeetingTitle("google-meet", meetLocaleDoc), "APAC Weekly Sync");
  const mRes = extractCaptionsFromDocument("google-meet", meetLocaleDoc);
  assert.equal(mRes.captions.length, 1, "System transcription status line must be ignored");
  assert.equal(mRes.captions[0]!.text, "Ship the localized build tomorrow.");

  // 5. Rolling-window suffix-prefix stitching (Zoom/Meet persistent overlay drops old front words)
  assert.equal(
    stitchRollingCaption(
      "We decided to ship the v0.1 release",
      "ship the v0.1 release on Friday morning",
    ),
    "We decided to ship the v0.1 release on Friday morning",
  );
  assert.equal(
    stitchRollingCaption(
      "我们决定本周五正式发布这个版本",
      "正式发布这个版本并同步上架商店",
    ),
    "我们决定本周五正式发布这个版本并同步上架商店",
  );
  const now = 1_760_000_000_000;
  const merger = new CaptionMerger({ meetingId: "m_roll", startedAt: now });
  merger.ingest({ speaker: "DS", text: "We decided to ship the v0.1 release", timestampMs: now, nodeKey: "zoom:1" });
  const r2 = merger.ingest({
    speaker: "DS",
    text: "ship the v0.1 release on Friday morning",
    timestampMs: now + 1500,
    nodeKey: "zoom:1",
  });
  assert.equal(r2.action, "updated");
  assert.equal(r2.utterance?.text, "We decided to ship the v0.1 release on Friday morning");
  const rRepeat = merger.ingest({
    speaker: "DS",
    text: "release on Friday morning",
    timestampMs: now + 2000,
    nodeKey: "zoom:1",
  });
  assert.equal(rRepeat.action, "ignored", "Tail-only repeat must NOT overwrite or duplicate");

  // Short valid replies ("Friday", "好的") that happen to match prior tail word MUST NOT be dropped!
  const shortReply = merger.ingest({
    speaker: "DS",
    text: "morning",
    timestampMs: now + 2500,
    nodeKey: "zoom:2",
  });
  assert.equal(shortReply.action, "appended", "Valid 1-word reply matching prior tail must NOT be dropped");

  // Mixed CJK + ASCII rolling stitch preserves space before ASCII token and caps unbounded rolling length
  assert.equal(
    stitchRollingCaption("我们决定发布 v0.1", "决定发布 v0.1 release"),
    "我们决定发布 v0.1 release",
  );
  assert.equal(
    stitchRollingCaption("word ".repeat(350).trim(), "word word word extra"),
    null,
    "Rolling stitch must cap single utterance length so long monologues split cleanly",
  );

  // Generic Google Meet `div[role="region"][tabindex="0"]` WITHOUT caption blocks must NOT false-positive!
  const emptyRegionDoc: DocumentLike = {
    title: "Q4 Review - Google Meet",
    textContent: "",
    querySelector: (s) =>
      s === 'div[role="region"][tabindex="0"]'
        ? { textContent: "You joined the meeting", querySelector: () => null, querySelectorAll: () => [] }
        : null,
    querySelectorAll: (s) =>
      s === 'div[role="region"][tabindex="0"]'
        ? [{ textContent: "You joined the meeting", querySelector: () => null, querySelectorAll: () => [] }]
        : [],
  };
  const emptyRegionRes = extractCaptionsFromDocument("google-meet", emptyRegionDoc);
  assert.equal(emptyRegionRes.containerFound, false, "Non-caption generic region must NOT false-positive as CC container");
  assert.equal(emptyRegionRes.captions.length, 0);
});

test("Round-2 Adversarial Audit Regressions: C0 control-char stripping across SRT/VTT/MD/HTML/Summary, layout overflow CSS, caption-observer invalidation timer guard, and BYOK finally race guard", () => {
  const now = 1_760_000_000_000;
  const ctrl = "\x00\x08\x0b\x0c\x1f\x7f";
  const CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
  const meeting = {
    id: "m_r2",
    title: `Hostile ${ctrl} -\x00-> <script>window.__xss=1</script> 👨‍👩‍👧‍👦`,
    platform: "google-meet" as const,
    url: "https://meet.google.com/abc-defg-hij",
    startedAt: now,
    endedAt: now + 60_000,
    language: "en" as const,
    participants: [`Alice${ctrl}-\x00->`],
    utteranceCount: 1,
    wordCount: 10,
    tags: [],
    status: "ended" as const,
  };
  const utterances: UtteranceRecord[] = [
    {
      id: "u_r2_1",
      meetingId: "m_r2",
      speaker: `Alice${ctrl}-\x00->`,
      text: `We decided ${ctrl} to ship -\x00-> by Friday 👨‍👩‍👧‍👦`,
      timestampMs: now + 1000,
      relativeSec: 1,
      tag: "action",
      pinned: false,
    },
  ];

  // 1. Offline summary, Markdown, SRT, WebVTT, and HTML must contain ZERO raw C0/DEL control chars
  //    and block NUL-smuggled `-\x00->` arrows in SRT/VTT
  const sumMd = generateOfflineSummary(meeting, utterances, "executive", "en");
  assert.equal(CTRL_RE.test(sumMd), false, "Offline summary must strip C0 control chars");

  const md = exportMarkdown({
    meeting,
    utterances,
    summary: {
      id: "s_r2",
      meetingId: "m_r2",
      provider: "offline",
      templateId: "executive",
      markdown: `## Notes\n- Line with ${ctrl} control bytes`,
      createdAt: now,
    },
  });
  assert.equal(CTRL_RE.test(md), false, "Markdown export must strip C0 control chars");

  const srt = exportSrt(utterances);
  assert.equal(CTRL_RE.test(srt), false, "SRT export must strip C0 control chars");
  assert.equal(srt.split("\n").filter((l) => l.includes("-->")).length, 1, "SRT must neutralize NUL-smuggled -->");

  const vtt = exportVtt(utterances, meeting.title);
  assert.equal(CTRL_RE.test(vtt), false, "VTT export must strip C0 control chars");
  assert.equal(vtt.split("\n").filter((l) => l.includes("-->")).length, 1, "VTT must neutralize NUL-smuggled -->");

  const html = exportInteractiveHtml({
    meeting,
    utterances,
    summary: {
      id: "s_r2_h",
      meetingId: "m_r2",
      provider: "offline",
      templateId: "executive",
      markdown: sumMd,
      createdAt: now,
    },
  });
  assert.equal(CTRL_RE.test(html), false, "HTML export must strip C0 control chars");
  assert.match(html, /\.table-wrap\s*\{[^}]*overflow-x:\s*auto/);
  assert.match(html, /\.utt-text\s*\{[^}]*overflow-wrap:\s*anywhere/);

  // 2. Hub/Sidebar CSS enforces overflow-wrap on long speaker names, summary output, BYOK error & toast
  const css = fs.readFileSync(path.join(root, "extension", "styles", "ui.css"), "utf8");
  assert.match(css, /\.speaker-name\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.speaker-name-btn\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.speaker-bar-meta-left\s*>\s*span:first-child\s*\{[^}]*text-overflow:\s*ellipsis/);
  assert.match(css, /\.byok-test-status\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.toast-bar\s*\{[^}]*overflow-wrap:\s*anywhere/);

  // 3. caption-observer checks `if (disposed) return;` after scanAndSend & removes pagehide listener in teardown
  const observerSrc = fs.readFileSync(path.join(root, "src", "content", "caption-observer.ts"), "utf8");
  assert.match(observerSrc, /scanAndSend\(false\);\s*if \(disposed\) return;\s*throttleTimer = setTimeout/);
  assert.match(observerSrc, /window\.removeEventListener\("pagehide", teardown\)/);

  // 4. hub.ts guards BYOK loading-state reset inside controller identity checks
  const hubSrc = fs.readFileSync(path.join(root, "src", "ui", "hub.ts"), "utf8");
  assert.match(hubSrc, /if \(activeTestController === controller\)\s*\{\s*activeTestController = null;\s*isTestingConnection = false;/);
  assert.match(hubSrc, /if \(activeGenerateController === controller\)\s*\{\s*activeGenerateController = null;\s*isGenerating = false;/);
});

test("Audit Round-3: CaptionMerger SW cold-wake updatedAtMs continuity, non-HTML guard, Chrome Side Panel copy & serialized Hub utterance mutations", () => {
  const root = process.cwd();

  // 1. CaptionMerger persists updatedAtMs so SW termination mid-monologue preserves the 8s rolling merge window
  const t0 = 1_750_000_000_000;
  const mergerBeforeSleep = new CaptionMerger({ meetingId: "mtg_r3_sw", startedAt: t0 });
  const r1 = mergerBeforeSleep.ingest({ speaker: "Bob", text: "We need", timestampMs: t0 });
  assert.equal(r1.action, "appended");
  const r2 = mergerBeforeSleep.ingest({
    speaker: "Bob",
    text: "We need to ship",
    timestampMs: t0 + 5_000,
  });
  assert.equal(r2.action, "updated");
  assert.equal(r2.utterance?.timestampMs, t0, "Original timestampMs must remain stable for ordering");
  assert.equal(r2.utterance?.updatedAtMs, t0 + 5_000, "updatedAtMs must record latest rolling touch");

  // Simulate Chrome MV3 Service Worker forced termination & rehydration from IndexedDB
  const persistedUtterances = mergerBeforeSleep.getUtterances();
  const mergerAfterWake = new CaptionMerger({
    meetingId: "mtg_r3_sw",
    startedAt: t0,
    initialUtterances: persistedUtterances,
  });
  // Arrives at t0 + 9_000ms (> 8s from t0, but only 4s from t0 + 5_000ms!) without nodeKey
  const r3 = mergerAfterWake.ingest({
    speaker: "Bob",
    text: "We need to ship v0.1.0 on Thursday.",
    timestampMs: t0 + 9_000,
  });
  assert.equal(
    r3.action,
    "updated",
    "Rolling continuation 4s after last update must still merge in-place after SW restart",
  );
  assert.equal(mergerAfterWake.getUtteranceCount(), 1);
  assert.equal(mergerAfterWake.getUtterances()[0]?.text, "We need to ship v0.1.0 on Thursday.");

  // 1b. Same-batch captions sharing one timestampMs get strictly monotonic timestampMs
  //     so IndexedDB rehydration after SW restart never inverts [Alice, Bob] into [Bob, Alice]
  const batchMerger = new CaptionMerger({ meetingId: "mtg_r3_batch", startedAt: t0 });
  const b1 = batchMerger.ingest({ speaker: "Alice", text: "First line in batch.", timestampMs: t0 });
  const b2 = batchMerger.ingest({ speaker: "Bob", text: "We need to ship", timestampMs: t0 });
  assert.ok(b1.utterance && b2.utterance);
  assert.ok(
    b2.utterance.timestampMs > b1.utterance.timestampMs,
    "Second utterance in same batch must have strictly greater timestampMs than first",
  );
  // Simulate IndexedDB returning utterances in reversed/random primary-key order before listUtterancesByMeeting sort
  const rehydratedSorted = [b2.utterance, b1.utterance].sort(
    (a, b) => a.timestampMs - b.timestampMs || a.relativeSec - b.relativeSec,
  );
  const afterBatchWake = new CaptionMerger({
    meetingId: "mtg_r3_batch",
    startedAt: t0,
    initialUtterances: rehydratedSorted,
  });
  const b3 = afterBatchWake.ingest({
    speaker: "Bob",
    text: "We need to ship v0.1.0 cleanly.",
    timestampMs: t0 + 2_000,
  });
  assert.equal(b3.action, "updated");
  assert.equal(afterBatchWake.getUtteranceCount(), 2);
  assert.equal(afterBatchWake.getUtterances()[0]?.speaker, "Alice");
  assert.equal(afterBatchWake.getUtterances()[1]?.text, "We need to ship v0.1.0 cleanly.");

  // 2. caption-observer guards non-HTML documents (SVG/XML/null body) before mounting Shadow DOM
  const observerSrc = fs.readFileSync(path.join(root, "src", "content", "caption-observer.ts"), "utf8");
  assert.match(observerSrc, /function isHtmlMeetingDocument\(/);
  assert.match(observerSrc, /if \(!isHtmlMeetingDocument\(document\)\) return;/);

  // 3. Chromium build uses Chrome Side Panel terminology while Firefox build keeps Sidebar
  const crPopup = fs.readFileSync(path.join(root, "dist-chromium", "popup.html"), "utf8");
  const crSidebar = fs.readFileSync(path.join(root, "dist-chromium", "sidebar.html"), "utf8");
  assert.ok(crPopup.includes(">Open Side Panel<"));
  assert.ok(!crPopup.includes(">Open Sidebar<"));
  assert.ok(crSidebar.includes("<title>MuteJot Live Side Panel</title>"));

  const ffPopup = fs.readFileSync(path.join(root, "dist-firefox", "popup.html"), "utf8");
  const ffSidebar = fs.readFileSync(path.join(root, "dist-firefox", "sidebar.html"), "utf8");
  assert.ok(ffPopup.includes(">Open Sidebar<"));
  assert.ok(ffSidebar.includes("<title>MuteJot Live Sidebar</title>"));

  // 4. Hub serializes utterance mutations (delete/edit/tag) & deduplicates identical offline summaries
  const hubSrc = fs.readFileSync(path.join(root, "src", "ui", "hub.ts"), "utf8");
  assert.match(hubSrc, /function serializeUtteranceMutation</);
  assert.match(hubSrc, /async function deleteUtteranceLine[\s\S]*await serializeUtteranceMutation\(/);
  assert.match(hubSrc, /latest\.provider === "offline" &&\s*latest\.templateId === summaryTemplateId &&\s*latest\.markdown === md/);
});

test("Audit Round-5: Immediate popup/sidebar localized first render, MV3 SW unhandled-rejection guard, and clean key topic punctuation", () => {
  const root = process.cwd();

  // 1. Popup and Sidebar paint localized UI & isot.si links immediately after loading prefs (before awaiting SW/IDB)
  const popupSrc = fs.readFileSync(path.join(root, "src", "ui", "popup.ts"), "utf8");
  const sidebarSrc = fs.readFileSync(path.join(root, "src", "ui", "sidebar.ts"), "utf8");
  assert.match(popupSrc, /applyThemeToDocument\(theme\);\s*render\(\);\s*await refreshData\(\);/);
  assert.match(sidebarSrc, /applyThemeToDocument\(theme\);\s*render\(\);\s*await refresh\(\);/);

  // 2. Background fire-and-forget listeners wrap serializeTask with .catch() to avoid SW unhandled rejections
  const bgSrc = fs.readFileSync(path.join(root, "src", "background", "background.ts"), "utf8");
  assert.match(bgSrc, /function runSerializedTask\(fn: \(\) => Promise<unknown>\): void \{\s*void serializeTask\(fn\)\.catch\(\(\) => undefined\);/);
  assert.equal(/void serializeTask\((?!fn\)\.catch\()/.test(bgSrc), false, "All fire-and-forget listeners must use runSerializedTask");

  // 3. Key topics trim sentence-final periods/hyphens ("upload." -> "upload") while preserving version/tech tokens
  const now = Date.now();
  const sample: UtteranceRecord[] = [
    {
      id: "u1",
      meetingId: "m_r5",
      speaker: "Alice",
      text: "Verify all export formats before CWS upload. Ship v0.1.0 and C++ parser.",
      timestampMs: now,
      relativeSec: 0,
      tag: "action",
      pinned: false,
    },
  ];
  const topics = extractKeyTopics(sample, 10);
  assert.ok(topics.includes("upload"), `Expected clean 'upload' topic, got ${JSON.stringify(topics)}`);
  assert.equal(topics.includes("upload."), false, "Trailing period must not pollute key topic badge");
  assert.ok(topics.includes("v0.1.0"), `Expected 'v0.1.0' preserved, got ${JSON.stringify(topics)}`);
  assert.ok(
    topics.some((k) => k.toLowerCase() === "c++"),
    `Expected 'c++' preserved, got ${JSON.stringify(topics)}`,
  );
});
