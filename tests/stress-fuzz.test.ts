import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzeMeetingOffline,
  generateByokSummary,
  generateOfflineSummary,
  testByokConnection,
} from "../src/ai/summarizer.js";
import {
  extractCaptionsFromDocument,
  type DocumentLike,
  type QueryableNode,
} from "../src/content/platform-adapters.js";
import {
  CaptionMerger,
  computeSpeakerStats,
  normalizeCaptionText,
} from "../src/core/caption-merger.js";
import { parseTranscriptText } from "../src/core/transcript-parser.js";
import { buildMeetingDocx } from "../src/export/docx-exporter.js";
import { exportInteractiveHtml } from "../src/export/html-exporter.js";
import { exportMarkdown } from "../src/export/markdown-exporter.js";
import { exportSrt, exportVtt } from "../src/export/srt-vtt-exporter.js";
import { crc32, readZipEntries } from "../src/export/zip-writer.js";
import { extractOriginPattern, normalizeByokBaseUrl } from "../src/shared/platform.js";
import type {
  ByokProvider,
  ByokSettings,
  MeetingBundle,
  MeetingRecord,
  SummaryTemplateId,
  UtteranceRecord,
  UtteranceTag,
} from "../src/shared/types.js";
import {
  deleteMeetingCascade,
  deleteUtteranceAndUpdateMeeting,
  MAX_BACKUP_JSON_BYTES,
  openMeetingDb,
  parseMeetingBackupJson,
  putMeetingAndUtterances,
  recomputeMeetingMetadata,
  renameSpeakerInUtterances,
} from "../src/storage/meeting-db.js";

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const ILLEGAL_XML10_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/;

/** Deterministic Mulberry32 PRNG for reproducible fuzzing. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Strict XML 1.0 well-formedness verifier:
 * checks XML declaration, zero illegal XML 1.0 chars, zero lone UTF-16 surrogates,
 * zero raw `]]>` in text, zero unescaped `&` or `<` in text/attributes, and exact tag balance.
 */
function assertStrictXml10WellFormed(xml: string, entryName: string): void {
  assert.ok(xml.startsWith('<?xml version="1.0"'), `${entryName}: missing XML 1.0 declaration`);
  assert.equal(ILLEGAL_XML10_RE.test(xml), false, `${entryName}: contains illegal XML 1.0 control char`);
  assert.equal(LONE_SURROGATE_RE.test(xml), false, `${entryName}: contains lone UTF-16 surrogate`);

  const ENTITY_RE = /^&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/;
  const checkText = (segment: string, context: string) => {
    assert.equal(segment.includes("]]>"), false, `${entryName}: raw ]]> in ${context}`);
    assert.equal(segment.includes("<"), false, `${entryName}: unescaped < in ${context}`);
    for (let i = 0; i < segment.length; i++) {
      if (segment[i] === "&") {
        assert.ok(
          ENTITY_RE.test(segment.slice(i, i + 16)),
          `${entryName}: unescaped & in ${context}: ${segment.slice(i, i + 20)}`,
        );
      }
    }
  };

  let pos = 0;
  // Skip XML declaration
  const declEnd = xml.indexOf("?>");
  assert.ok(declEnd > 0, `${entryName}: unterminated XML declaration`);
  pos = declEnd + 2;

  const stack: string[] = [];
  let rootCount = 0;

  while (pos < xml.length) {
    const lt = xml.indexOf("<", pos);
    if (lt === -1) {
      checkText(xml.slice(pos), "trailing text");
      assert.equal(xml.slice(pos).trim(), "", `${entryName}: non-whitespace trailing content`);
      break;
    }
    if (lt > pos) {
      const textChunk = xml.slice(pos, lt);
      if (stack.length === 0) {
        assert.equal(textChunk.trim(), "", `${entryName}: text outside root element`);
      } else {
        checkText(textChunk, `text inside <${stack[stack.length - 1]}>`);
      }
    }
    const gt = xml.indexOf(">", lt + 1);
    assert.ok(gt > lt, `${entryName}: unclosed < tag at ${lt}`);
    const tagBody = xml.slice(lt + 1, gt);
    assert.equal(tagBody.includes("<"), false, `${entryName}: raw < inside tag <${tagBody.slice(0, 40)}>`);

    if (tagBody.startsWith("/")) {
      const closeName = tagBody.slice(1).trim();
      const expected = stack.pop();
      assert.equal(closeName, expected, `${entryName}: mismatched closing tag </${closeName}> vs <${expected}>`);
    } else {
      const selfClosing = tagBody.endsWith("/");
      const inner = selfClosing ? tagBody.slice(0, -1).trim() : tagBody.trim();
      const nameMatch = /^([A-Za-z_][\w:.-]*)/.exec(inner);
      assert.ok(nameMatch, `${entryName}: invalid tag name in <${tagBody.slice(0, 40)}>`);
      const tagName = nameMatch[1]!;

      // Validate attribute syntax & values
      let attrCursor = nameMatch[0].length;
      const seenAttrs = new Set<string>();
      while (attrCursor < inner.length) {
        while (attrCursor < inner.length && /\s/.test(inner[attrCursor]!)) attrCursor++;
        if (attrCursor >= inner.length) break;
        const eq = inner.indexOf("=", attrCursor);
        assert.ok(eq > attrCursor, `${entryName}: malformed attribute in <${tagName}>`);
        const attrName = inner.slice(attrCursor, eq).trim();
        assert.ok(/^[A-Za-z_][\w:.-]*$/.test(attrName), `${entryName}: invalid attr name ${attrName}`);
        assert.equal(seenAttrs.has(attrName), false, `${entryName}: duplicate attr ${attrName} on <${tagName}>`);
        seenAttrs.add(attrName);
        const quote = inner[eq + 1];
        assert.ok(quote === '"' || quote === "'", `${entryName}: unquoted attr ${attrName}`);
        const closeQuote = inner.indexOf(quote, eq + 2);
        assert.ok(closeQuote > eq + 1, `${entryName}: unterminated attr ${attrName}`);
        checkText(inner.slice(eq + 2, closeQuote), `attribute ${attrName} on <${tagName}>`);
        attrCursor = closeQuote + 1;
      }

      if (stack.length === 0) rootCount++;
      if (!selfClosing) {
        stack.push(tagName);
      }
    }
    pos = gt + 1;
  }

  assert.equal(stack.length, 0, `${entryName}: unclosed XML tags: ${stack.join(", ")}`);
  assert.equal(rootCount, 1, `${entryName}: expected exactly 1 root element, got ${rootCount}`);
}

/** Verifies raw PKZIP binary headers (Local File Headers, Central Directory, EOCD, CRC32). */
function verifyZipBinaryStructure(zipBytes: Uint8Array, expectedEntryCount: number): void {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const eocdOff = zipBytes.byteLength - 22;
  assert.equal(view.getUint32(eocdOff, true), 0x06054b50, "Missing EOCD signature");
  const count = view.getUint16(eocdOff + 10, true);
  assert.equal(count, expectedEntryCount, "EOCD entry count mismatch");
  const cdSize = view.getUint32(eocdOff + 12, true);
  const cdOff = view.getUint32(eocdOff + 16, true);
  assert.equal(cdOff + cdSize, eocdOff, "Central Directory does not abut EOCD");

  let cursor = cdOff;
  for (let i = 0; i < count; i++) {
    assert.equal(view.getUint32(cursor, true), 0x02014b50, `Bad CD sig at ${i}`);
    const flags = view.getUint16(cursor + 8, true);
    assert.equal((flags & 0x0800) !== 0, true, `UTF-8 flag missing on CD entry ${i}`);
    const cdCrc = view.getUint32(cursor + 16, true);
    const cdComp = view.getUint32(cursor + 20, true);
    const cdUncomp = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localOff = view.getUint32(cursor + 42, true);

    assert.equal(view.getUint32(localOff, true), 0x04034b50, `Bad Local Header sig at ${i}`);
    assert.equal(view.getUint16(localOff + 6, true), flags, `Local/CD flags mismatch at ${i}`);
    assert.equal(view.getUint32(localOff + 14, true), cdCrc, `Local/CD CRC mismatch at ${i}`);
    assert.equal(view.getUint32(localOff + 18, true), cdComp, `Local/CD compSize mismatch at ${i}`);
    assert.equal(view.getUint32(localOff + 22, true), cdUncomp, `Local/CD uncompSize mismatch at ${i}`);
    assert.equal(view.getUint16(localOff + 26, true), nameLen, `Local/CD nameLen mismatch at ${i}`);

    cursor += 46 + nameLen + extraLen + commentLen;
  }
  assert.equal(cursor, eocdOff, "Central Directory cursor mismatch");
}

// ============================================================================
// 1. CaptionMerger 5,000-caption stress + invariants
// ============================================================================
test("Stress/Fuzz 1: CaptionMerger 5,000-caption PRNG stream invariants (<300ms, zero NaN/surrogates, case-insensitive participants)", () => {
  const rand = mulberry32(0xdeadbeef);
  const baseTs = 1_750_000_000_000;
  const merger = new CaptionMerger({
    meetingId: "mtg_stress_5k",
    startedAt: baseTs,
    initialUtterances: [
      {
        id: "utt_seed_1",
        meetingId: "mtg_stress_5k",
        speaker: "Alice",
        text: "Initial seed line 👨‍👩‍👧‍👦",
        timestampMs: baseTs,
        relativeSec: 0,
        tag: "none",
        pinned: false,
      },
      {
        id: "utt_seed_2",
        meetingId: "mtg_stress_5k",
        speaker: "alice",
        text: "Lowercase seed line",
        timestampMs: baseTs + 1000,
        relativeSec: 1,
        tag: "none",
        pinned: false,
      },
    ],
  });

  const speakerPool = [
    "Alice",
    "alice",
    "ALICE",
    "Bob",
    "bob",
    "张经理",
    "陈默",
    "👩‍💻 Dev",
    `${"LongSpeaker".repeat(8)}👨‍👩‍👧‍👦`,
    "Bad\uD800Spk\uDC00",
  ];
  const nodeKeys = Array.from({ length: 12 }, (_, i) => `nk:${i}`);
  const phrases = [
    "We need to finalize the release checklist",
    "我们决定周四发布离线纪要版本",
    "Family emoji 👨‍👩‍👧‍👦 and combining e\u0301 a\u0308\u0323 test",
    "Corrupted \uD800 lone \uDC00 surrogate \u200B text",
    "Short ack",
    "好的我确认了方案细节",
    "Performance budget stays under 300ms",
    "请陈默跟进客户端回归测试",
  ];
  const tags: UtteranceTag[] = ["none", "highlight", "action", "decision", "question"];

  let curTs = baseTs + 2000;
  let lastPhrase = phrases[0]!;
  let lastSpk = speakerPool[0]!;
  const startWall = performance.now();

  for (let i = 0; i < 5000; i++) {
    const jitter = Math.floor(rand() * 20_000) - 5_000; // [-5000ms, +15000ms]
    curTs = Math.max(baseTs - 3000, curTs + jitter);
    const r = rand();

    if (r < 0.04) {
      // Manual note injection (including NaN timestamp and explicit relativeSecOverride)
      const useOverride = rand() < 0.5;
      merger.appendManual(
        speakerPool[Math.floor(rand() * speakerPool.length)]!,
        `${phrases[i % phrases.length]} #${i}`,
        tags[i % tags.length]!,
        rand() < 0.1 ? Number.NaN : curTs,
        useOverride ? Math.floor(rand() * 5000) : undefined,
      );
      continue;
    }

    if (r < 0.06) {
      merger.tagLatest(tags[(i % 4) + 1]!);
      continue;
    }

    // Mix of rolling prefix growth, truncation, revision, and rapid speaker switches
    const keepSpeaker = rand() < 0.45;
    const spk = keepSpeaker ? lastSpk : speakerPool[Math.floor(rand() * speakerPool.length)]!;
    const nk = rand() < 0.75 ? nodeKeys[Math.floor(rand() * nodeKeys.length)] : undefined;

    let text: string;
    const mode = rand();
    if (keepSpeaker && mode < 0.35) {
      text = `${lastPhrase} ext${i}`;
    } else if (keepSpeaker && mode < 0.5) {
      text = lastPhrase.slice(0, Math.max(3, Math.floor(lastPhrase.length / 2)));
    } else {
      text = `${phrases[Math.floor(rand() * phrases.length)]} turn${i}`;
    }

    merger.ingest({
      speaker: spk,
      text,
      timestampMs: rand() < 0.02 ? Number.NaN : curTs,
      nodeKey: nk,
    });
    lastPhrase = text;
    lastSpk = spk;
  }

  const elapsedMs = performance.now() - startWall;
  assert.ok(elapsedMs < 300, `5,000-caption stress took ${elapsedMs.toFixed(1)}ms (budget < 300ms)`);

  const utterances = merger.getUtterances();
  assert.ok(utterances.length > 500, "Expected substantial utterances after 5,000 events");

  // Unique IDs, zero NaN/Infinity, zero lone UTF-16 surrogates, ZWJ intact
  const seenIds = new Set<string>();
  let foundZwj = false;
  for (const u of utterances) {
    assert.equal(seenIds.has(u.id), false, `Duplicate utterance ID: ${u.id}`);
    seenIds.add(u.id);
    assert.equal(Number.isFinite(u.relativeSec) && u.relativeSec >= 0, true, `Bad relativeSec: ${u.relativeSec}`);
    assert.equal(Number.isFinite(u.timestampMs), true, `Bad timestampMs: ${u.timestampMs}`);
    assert.equal(LONE_SURROGATE_RE.test(u.text), false, `Lone surrogate in utterance text: ${u.id}`);
    assert.equal(LONE_SURROGATE_RE.test(u.speaker), false, `Lone surrogate in speaker: ${u.id}`);
    if (u.text.includes("👨‍👩‍👧‍👦")) foundZwj = true;
  }
  assert.equal(foundZwj, true, "Emoji ZWJ sequence 👨‍👩‍👧‍👦 must be preserved intact by CaptionMerger");

  // Strict case-insensitive participant uniqueness
  const mergerParticipants = merger.getParticipants();
  const lowerMergerParticipants = new Set(mergerParticipants.map((p) => p.toLowerCase()));
  assert.equal(
    mergerParticipants.length,
    lowerMergerParticipants.size,
    `Duplicate case-variant participants in CaptionMerger: ${JSON.stringify(mergerParticipants)}`,
  );
  for (const p of mergerParticipants) {
    assert.equal(LONE_SURROGATE_RE.test(p), false, `Lone surrogate in participant: ${p}`);
  }

  // Exact wordCount & participant parity with recomputeMeetingMetadata
  const baseMeeting: MeetingRecord = {
    id: "mtg_stress_5k",
    title: "Stress Meeting",
    platform: "google-meet",
    url: "",
    startedAt: baseTs,
    endedAt: null,
    language: "en",
    participants: [],
    utteranceCount: 0,
    wordCount: 0,
    tags: [],
    status: "live",
  };
  const recomputed = recomputeMeetingMetadata(baseMeeting, utterances);
  assert.equal(Number.isFinite(merger.getTotalWordCount()), true);
  assert.equal(merger.getTotalWordCount(), recomputed.wordCount);
  assert.equal(merger.getUtteranceCount(), recomputed.utteranceCount);
  assert.equal(
    recomputed.participants.length,
    new Set(recomputed.participants.map((p) => p.toLowerCase())).size,
  );

  // Speaker stats have zero NaN/Infinity
  const stats = computeSpeakerStats(utterances);
  for (const s of stats) {
    assert.equal(Number.isFinite(s.wordCount) && s.wordCount > 0, true);
    assert.equal(Number.isFinite(s.sharePercent) && s.sharePercent >= 0, true);
    assert.equal(Number.isFinite(s.estimatedSeconds) && s.estimatedSeconds > 0, true);
  }

  // Batch rename merges case-insensitively and updates metadata cleanly
  const renamed = renameSpeakerInUtterances(utterances, "ALICE", "Bob");
  const afterRename = recomputeMeetingMetadata(recomputed, renamed.utterances);
  assert.equal(
    afterRename.participants.some((p) => p.toLowerCase() === "alice"),
    false,
  );
  assert.equal(
    afterRename.participants.filter((p) => p.toLowerCase() === "bob").length,
    1,
  );
  assert.equal(afterRename.wordCount, recomputed.wordCount);
});

// ============================================================================
// 2. transcript-parser.ts + srt-vtt-exporter.ts fuzz, round-trip & ReDoS
// ============================================================================
test("Stress/Fuzz 2: transcript-parser + srt/vtt round-trip & hostile ReDoS immunity (<100ms)", () => {
  // ReDoS checks (all must complete in < 100ms)
  const redosPayloads: Array<{ name: string; input: string }> = [
    { name: "100KB single-line plain text", input: "word ".repeat(20_000) },
    { name: "100KB repeated timestamps/spaces/colons", input: "00:00:00 : :  ".repeat(7_500) },
    { name: "100KB colons only", input: ":".repeat(100_000) },
    { name: "100KB spaces + newlines", input: ("   \t  \n").repeat(14_000) },
    {
      name: "VTT exponential class backtracking <v.a.a...!",
      input: `WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<v${".a".repeat(32)}!`,
    },
    {
      name: "VTT exponential class backtracking <c.a.a...!",
      input: `WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<c${".a".repeat(32)}!`,
    },
    {
      name: "VTT quadratic unclosed <a tags (80KB)",
      input: `WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n${"<a".repeat(40_000)}`,
    },
    {
      name: "VTT quadratic unclosed <i  tags (90KB)",
      input: `WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n${"<i ".repeat(30_000)}`,
    },
  ];

  for (const { name, input } of redosPayloads) {
    const t0 = performance.now();
    const res = parseTranscriptText(input);
    const dt = performance.now() - t0;
    assert.ok(dt < 100, `ReDoS failure on "${name}": took ${dt.toFixed(1)}ms (budget < 100ms)`);
    assert.equal(Number.isFinite(res.meeting.wordCount), true);
  }

  // Hostile SRT & VTT round-trip
  const now = 1_750_000_000_000;
  const hostile: UtteranceRecord[] = [
    {
      id: "u1",
      meetingId: "m1",
      speaker: "Alice",
      text: "Flow A --> B and C ---> D and E ----> F",
      timestampMs: now,
      relativeSec: 0, // 00:00:00
      tag: "none",
      pinned: false,
    },
    {
      id: "u2",
      meetingId: "m1",
      speaker: "alice",
      text: "Check <v Spoofed> &amp; &lt; <tag> Array<string> 👨‍👩‍👧‍👦",
      timestampMs: now + 10_000,
      relativeSec: 10,
      tag: "action",
      pinned: false,
    },
    {
      id: "u3",
      meetingId: "m1",
      speaker: "张经理",
      text: "方案确认：第一行\r\n\r\n第二行",
      timestampMs: now + 10_000,
      relativeSec: 10, // simultaneous!
      tag: "decision",
      pinned: false,
    },
    {
      id: "u4",
      meetingId: "m1",
      speaker: "Bob",
      text: "Late night timestamp 25:59:59 check",
      timestampMs: now + 93_599_000,
      relativeSec: 93_599, // 25:59:59
      tag: "none",
      pinned: false,
    },
    {
      id: "u5",
      meetingId: "m1",
      speaker: "Carol",
      text: "Backwards timestamp cue",
      timestampMs: now + 5_000,
      relativeSec: 5,
      tag: "none",
      pinned: false,
    },
    {
      id: "u6",
      meetingId: "m1",
      speaker: "Dave",
      text: "Invalid numeric timestamp cue",
      timestampMs: now + 6_000,
      relativeSec: Number.NaN,
      tag: "none",
      pinned: false,
    },
  ];

  const srt = exportSrt(hostile);
  const vtt = exportVtt(hostile, "Title ---> Arrow ----> Test");

  // Header & cue payloads MUST contain ZERO stray "-->" (only the 6 cue timing lines!)
  assert.equal(srt.split("\n").filter((l) => l.includes("-->")).length, hostile.length);
  assert.equal(vtt.split("\n")[0]!.includes("-->"), false, "VTT header must never contain -->");
  assert.equal(vtt.split("\n").filter((l) => l.includes("-->")).length, hostile.length);
  assert.equal(srt.includes("NaN"), false);
  assert.equal(vtt.includes("NaN"), false);

  // Verify 00:00:00 and 25:59:59 formatted accurately
  assert.match(srt, /00:00:00,000 --> /);
  assert.match(srt, /25:59:59,000 --> /);
  assert.match(vtt, /00:00:00\.000 --> /);
  assert.match(vtt, /25:59:59\.000 --> /);

  // VTT round-trip is lossless for text & preserves speaker and 25:59:59
  const parsedVtt = parseTranscriptText(vtt);
  assert.equal(parsedVtt.utterances.length, hostile.length);
  assert.equal(parsedVtt.utterances[0]!.speaker, "Alice");
  assert.equal(parsedVtt.utterances[0]!.text, "Flow A --> B and C ---> D and E ----> F");
  assert.equal(parsedVtt.utterances[0]!.relativeSec, 0);
  assert.equal(parsedVtt.utterances[1]!.speaker, "alice");
  assert.equal(
    parsedVtt.utterances[1]!.text,
    "Check <v Spoofed> &amp; &lt; <tag> Array<string> 👨‍👩‍👧‍👦",
  );
  assert.equal(parsedVtt.utterances[2]!.speaker, "张经理");
  assert.equal(parsedVtt.utterances[2]!.text, "方案确认：第一行 第二行");
  assert.equal(parsedVtt.utterances[3]!.relativeSec, 93_599);
  assert.ok(parsedVtt.utterances[4]!.relativeSec >= 93_599);
  assert.ok(parsedVtt.utterances[5]!.relativeSec >= parsedVtt.utterances[4]!.relativeSec);
  // Case-insensitive participants uniqueness in parseTranscriptText
  assert.equal(
    parsedVtt.meeting.participants.length,
    new Set(parsedVtt.meeting.participants.map((p) => p.toLowerCase())).size,
  );

  // SRT round-trip MUST NOT let <v Spoofed> hijack speaker or strip <tag> / decode &amp; &lt;
  const parsedSrt = parseTranscriptText(srt);
  assert.equal(parsedSrt.utterances.length, hostile.length);
  assert.equal(parsedSrt.utterances[1]!.speaker, "alice");
  assert.equal(
    parsedSrt.utterances[1]!.text,
    "Check <v Spoofed> &amp; &lt; <tag> Array<string> 👨‍👩‍👧‍👦",
  );
  assert.equal(parsedSrt.utterances[2]!.speaker, "张经理");
  assert.equal(parsedSrt.utterances[2]!.text, "方案确认：第一行 第二行");
  assert.equal(parsedSrt.utterances[3]!.relativeSec, 93_599);
  assert.equal(
    parsedSrt.meeting.participants.length,
    new Set(parsedSrt.meeting.participants.map((p) => p.toLowerCase())).size,
  );
});

// ============================================================================
// 3. zip-writer.ts + docx-exporter.ts structural & XML 1.0 well-formedness stress
// ============================================================================
test("Stress/Fuzz 3: DOCX + ZIP 500-utterance hostile payload & empty meeting pass strict PKZIP, UTF-8 & XML 1.0 validation", async () => {
  const now = 1_750_000_000_000;
  const hostileUtterances: UtteranceRecord[] = Array.from({ length: 500 }, (_, i) => ({
    id: `utt_doc_${i}`,
    meetingId: "mtg_doc_stress",
    speaker: i % 3 === 0 ? `Alice & "Bob" <PM> \uD800` : i % 3 === 1 ? `张经理 '研发' \x07` : `👨‍👩‍👧‍👦 Team`,
    text: `Line ${i}: ]]> <>&"' NUL\x00 BEL\x07 ESC\x1B VT\x0B FF\x0C NONCHAR\uFFFE\uFFFF lone\uD800\uDC00 ZWJ 👨‍👩‍👧‍👦\r\nNext\rLine`,
    timestampMs: now + i * 3000,
    relativeSec: i === 5 ? Number.NaN : i * 3,
    tag: (["none", "highlight", "action", "decision", "question"] as const)[i % 5]!,
    pinned: i % 5 === 1,
  }));

  const hostileMeeting: MeetingRecord = {
    id: "mtg_doc_stress",
    title: `Hostile ]]> <>&"' \x00\x07\x1B \uD800\uDC00 👨‍👩‍👧‍👦 Meeting`,
    platform: "google-meet",
    url: "https://meet.google.com/abc-defg-hij",
    startedAt: now,
    endedAt: now + 1_500_000,
    language: "zh-CN",
    participants: ["Alice", "张经理"],
    utteranceCount: hostileUtterances.length,
    wordCount: 5000,
    tags: [],
    status: "ended",
  };

  const hostileSummaryMd = [
    "# Executive ]]> <Summary> & 'Notes'",
    "",
    "| Speaker | Turns | Share |",
    "| --- | ---: | ---: |",
    "| Alice & Bob | 10 | 50% |",
    "",
    "- [ ] **Alice**: Verify `code <tag> & ]]> \x00\uD800` by *Friday*",
    "- [x] **Bob**: Ship `v0.1.0` 👨‍👩‍👧‍👦",
    "1. Ordered item with *italic* and **bold** and `inline`",
    "> Blockquote with \x1B ESC and ]]> and &",
    "```ts",
    "const x = a < b && c > d; // ]]>",
    "```",
  ].join("\n");

  const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

  // Case A: 500 hostile utterances + rich markdown summary
  const docxBytes = await buildMeetingDocx({
    meeting: hostileMeeting,
    utterances: hostileUtterances,
    summary: {
      id: "sum_doc_stress",
      meetingId: hostileMeeting.id,
      provider: "offline",
      templateId: "executive",
      markdown: hostileSummaryMd,
      createdAt: now,
    },
  });

  verifyZipBinaryStructure(docxBytes, 5);
  const entries = await readZipEntries(docxBytes);
  assert.equal(entries.size, 5);

  for (const [entryPath, bytes] of entries.entries()) {
    assert.ok(crc32(bytes) >= 0);
    const decoded = strictUtf8.decode(bytes);
    assertStrictXml10WellFormed(decoded, entryPath);
  }

  const docXml = strictUtf8.decode(entries.get("word/document.xml")!);
  assert.equal(docXml.includes("👨‍👩‍👧‍👦"), true, "DOCX must preserve valid ZWJ emoji");
  assert.equal(docXml.includes("NaN"), false, "DOCX must contain zero NaN");

  // Verify single NaN relativeSec does NOT poison duration calculation when endedAt is null
  const noEndDocx = await buildMeetingDocx({
    meeting: { ...hostileMeeting, endedAt: null },
    utterances: hostileUtterances,
    summary: null,
  });
  const noEndXml = strictUtf8.decode((await readZipEntries(noEndDocx)).get("word/document.xml")!);
  assert.match(noEndXml, /24m 57s/, "Valid utterances' max relativeSec must survive a NaN sibling");

  // Case B: Empty meeting (0 utterances, no summary)
  const emptyDocx = await buildMeetingDocx({
    meeting: { ...hostileMeeting, title: "", utteranceCount: 0, wordCount: 0, participants: [] },
    utterances: [],
    summary: null,
  });
  verifyZipBinaryStructure(emptyDocx, 5);
  const emptyEntries = await readZipEntries(emptyDocx);
  for (const [entryPath, bytes] of emptyEntries.entries()) {
    assertStrictXml10WellFormed(strictUtf8.decode(bytes), `empty:${entryPath}`);
  }
});

// ============================================================================
// 4. html-exporter.ts & markdown-exporter.ts adversarial XSS & syntax stress
// ============================================================================
test("Stress/Fuzz 4: HTML exporter XSS/script isolation & Markdown YAML/table/list injection stress", () => {
  const now = 1_750_000_000_000;
  const xss1 = `</script><img src=x onerror=1>`;
  const xss2 = `</title><script>alert(1)</script>`;
  const xss3 = `</style><svg onload=1><!-- evil -->`;
  const trickySpeaker = `O'Reilly "Bob" \\ | \nNext`;

  const utterances: UtteranceRecord[] = [
    {
      id: "u1",
      meetingId: "m_xss",
      speaker: "All",
      text: `${xss1} ${xss2} ${xss3}`,
      timestampMs: now,
      relativeSec: 5,
      tag: "action",
      pinned: false,
    },
    {
      id: "u2",
      meetingId: "m_xss",
      speaker: "all",
      text: "Lowercase all speaker",
      timestampMs: now + 5000,
      relativeSec: 10,
      tag: "highlight",
      pinned: true,
    },
    {
      id: "u3",
      meetingId: "m_xss",
      speaker: trickySpeaker,
      text: "Line1\nLine2\u2028Line3\u2029Line4\u0085Line5",
      timestampMs: now + 10000,
      relativeSec: Number.NaN,
      tag: "decision",
      pinned: false,
    },
    {
      id: "u4",
      meetingId: "m_xss",
      speaker: "",
      text: "Empty speaker edge case",
      timestampMs: now + 15000,
      relativeSec: 20,
      tag: "none",
      pinned: false,
    },
  ];

  const meeting: MeetingRecord = {
    id: "m_xss",
    title: `---\nfoo: bar\ntrue\nnull\n#comment\u2028\u2029 ${xss1} ${xss2} ${xss3}`,
    platform: "google-meet",
    url: "https://meet.google.com/abc-defg-hij",
    startedAt: now,
    endedAt: now + 60_000,
    language: "en",
    participants: ["All", "all", trickySpeaker, "true", "null", "#comment", "---\nfoo: bar"],
    utteranceCount: utterances.length,
    wordCount: 30,
    tags: [],
    status: "ended",
  };

  // HTML Exporter XSS & Script Breakout Stress
  const html = exportInteractiveHtml({
    meeting,
    utterances,
    summary: {
      id: "s_xss",
      meetingId: meeting.id,
      provider: "offline",
      templateId: "executive",
      markdown: [
        `## ${xss1}`,
        `| Speaker | Note |`,
        `| --- | --- |`,
        `| ${xss2} | **${xss3}** \`${xss1}\` |`,
        `- [ ] ${xss1}`,
        `> ${xss3}`,
      ].join("\n"),
      createdAt: now,
    },
  });

  // Exactly ONE <script> open tag and ONE </script> close tag in the entire HTML output
  const scriptOpens = html.match(/<script\b/gi) ?? [];
  const scriptCloses = html.match(/<\/script>/gi) ?? [];
  assert.equal(scriptOpens.length, 1, `Expected exactly 1 <script>, got ${scriptOpens.length}`);
  assert.equal(scriptCloses.length, 1, `Expected exactly 1 </script>, got ${scriptCloses.length}`);

  // Extract script content and prove ZERO user data leaked inside <script>
  const scriptMatch = /<script>([\s\S]*?)<\/script>/i.exec(html);
  assert.ok(scriptMatch);
  const scriptBody = scriptMatch[1]!;
  assert.equal(scriptBody.includes("O'Reilly"), false);
  assert.equal(scriptBody.includes("onerror"), false);
  assert.equal(scriptBody.includes("foo: bar"), false);

  // Exactly ONE </title>, ONE </style>, ZERO raw XSS payloads, ZERO HTML comment injection, ZERO external URLs
  assert.equal((html.match(/<\/title>/gi) ?? []).length, 1);
  assert.equal((html.match(/<\/style>/gi) ?? []).length, 1);
  assert.equal(html.includes("<img "), false);
  assert.equal(html.includes("<svg "), false);
  assert.equal(html.includes("<!--"), false);
  assert.equal(/https?:\/\//i.test(html), false);

  // Speaker "All" option is distinct from empty-value "All Speakers" and empty speaker doesn't duplicate value=""
  const emptyOptions = html.match(/<option value="">/g) ?? [];
  // 1 for speaker filter ("All Speakers") + 1 for tag filter ("All Tags") = 2
  assert.equal(emptyOptions.length, 2, `Expected 2 default empty options, got ${emptyOptions.length}`);
  assert.match(html, /<option value="all">All<\/option>/);

  // Markdown Exporter YAML & Table Injection Stress
  const md = exportMarkdown({ meeting, utterances });
  assert.equal(/[\u2028\u2029\u0085]/.test(md), false, "Markdown must strip Unicode line separators");

  // Validate YAML frontmatter strictly
  const fmMatch = /^---\n([\s\S]*?)\n---\n/.exec(md);
  assert.ok(fmMatch, "Missing YAML frontmatter block");
  const fmLines = fmMatch[1]!.split("\n");
  assert.equal(fmLines.length, 8, `Unexpected frontmatter line count (YAML injection?): ${fmLines.join(" | ")}`);
  assert.equal(fmLines.some((l) => /^foo:\s*bar/.test(l)), false, "YAML key injection detected");
  for (const scalarKey of ["title", "platform", "date", "duration"]) {
    const line = fmLines.find((l) => l.startsWith(`${scalarKey}: `));
    assert.ok(line && /^[\w]+: "(?:\\.|[^"\\])*"$/.test(line), `Invalid quoted YAML scalar: ${line}`);
  }
  const partLine = fmLines.find((l) => l.startsWith("participants: "));
  assert.ok(partLine, "Missing participants frontmatter line");
  // Parse the JSON-compatible quoted array on participants line
  const parsedParticipants = JSON.parse(partLine!.slice("participants: ".length)) as string[];
  assert.equal(
    parsedParticipants.length,
    new Set(parsedParticipants.map((p) => p.toLowerCase())).size,
    "Markdown frontmatter participants must be case-insensitively unique",
  );
  assert.ok(parsedParticipants.includes("true"));
  assert.ok(parsedParticipants.includes("null"));
  assert.ok(parsedParticipants.includes("#comment"));

  // Speaker breakdown table rows must have exact 4 columns (5 pipe delimiters)
  const tableRows = md
    .split("\n")
    .filter((l) => l.startsWith("| ") && !l.startsWith("| ---") && !l.startsWith("| Speaker"));
  assert.ok(tableRows.length >= 2);
  for (const row of tableRows) {
    assert.equal(row.split("|").length, 6, `Corrupted Markdown table row (unescaped pipe?): ${row}`);
  }
});

// ============================================================================
// 5. summarizer.ts + platform.ts BYOK URL / hostile JSON / offline ReDoS stress
// ============================================================================
test("Stress/Fuzz 5: BYOK URL matrix (30+ hostile URLs), malformed provider JSON & 100KB offline summarizer ReDoS (<200ms)", async () => {
  // A. 30+ Hostile & Valid URL matrix
  const mustRejectUrls = [
    "http://127.0.0.1.evil.com/v1",
    "http://localhost.evil.com/v1",
    "http://[::1]:11434",
    "https://[::1]/v1",
    "https://[2001:db8::1]:8443/v1",
    "http://0.0.0.0:11434",
    "http://127.0.0.2:11434",
    "https://user:pass@api.openai.com/v1",
    "https://user@api.openai.com/v1",
    "https://:pass@api.openai.com/v1",
    "javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    "file:///etc/passwd",
    "data:text/html,<script>alert(1)</script>",
    "ftp://api.openai.com/v1",
    "http://api.openai.com/v1",
    "https://./v1",
    "https://api..openai.com/v1",
    "https://.api.openai.com/v1",
    "https://api.openai.com./v1",
    "vbscript:msgbox(1)",
    "",
    "   ",
    "not a url at all",
    "http://127.0.0.1@evil.com/v1",
  ];
  for (const bad of mustRejectUrls) {
    const norm = normalizeByokBaseUrl(bad);
    assert.equal(
      extractOriginPattern(norm),
      null,
      `Hostile URL MUST be rejected: raw=${JSON.stringify(bad)} norm=${JSON.stringify(norm)}`,
    );
  }

  const validCases: Array<{ raw: string; expectedOrigin: string; expectedNorm?: string }> = [
    {
      raw: "https://api.openai.com:443/v1?api-version=2024",
      expectedOrigin: "https://api.openai.com/*",
      expectedNorm: "https://api.openai.com:443/v1?api-version=2024",
    },
    {
      raw: "https://api.openai.com/v1?prefix=a/",
      expectedOrigin: "https://api.openai.com/*",
      expectedNorm: "https://api.openai.com/v1?prefix=a/",
    },
    {
      raw: "https://generativelanguage.googleapis.com/v1beta/models/?key=secret",
      expectedOrigin: "https://generativelanguage.googleapis.com/*",
    },
    {
      raw: "HTTPS://API.OPENAI.COM/v1///",
      expectedOrigin: "https://api.openai.com/*",
      expectedNorm: "HTTPS://API.OPENAI.COM/v1",
    },
    {
      raw: "HTTP://LOCALHOST:11434///",
      expectedOrigin: "http://localhost/*",
      expectedNorm: "HTTP://LOCALHOST:11434",
    },
    {
      raw: "HTTP://127.0.0.1:11434/api/",
      expectedOrigin: "http://127.0.0.1/*",
      expectedNorm: "HTTP://127.0.0.1:11434/api",
    },
    {
      raw: "127.0.0.1:11434",
      expectedOrigin: "http://127.0.0.1/*",
      expectedNorm: "http://127.0.0.1:11434",
    },
    {
      raw: "localhost:11434/",
      expectedOrigin: "http://localhost/*",
      expectedNorm: "http://localhost:11434",
    },
    {
      raw: "127.0.0.1.evil.com/v1",
      expectedOrigin: "https://127.0.0.1.evil.com/*",
      expectedNorm: "https://127.0.0.1.evil.com/v1",
    },
  ];
  for (const vc of validCases) {
    const norm = normalizeByokBaseUrl(vc.raw);
    if (vc.expectedNorm) {
      assert.equal(norm, vc.expectedNorm, `Unexpected normalization for ${vc.raw}`);
    }
    assert.equal(extractOriginPattern(norm), vc.expectedOrigin, `Unexpected origin for ${vc.raw}`);
  }

  // B. Malformed / adversarial JSON responses across ALL 4 providers + huge key-boundary error body
  const baseMeeting: MeetingRecord = {
    id: "m_byok",
    title: "BYOK Stress",
    platform: "manual",
    url: "",
    startedAt: 1_750_000_000_000,
    endedAt: null,
    language: "en",
    participants: ["Alice"],
    utteranceCount: 1,
    wordCount: 3,
    tags: [],
    status: "ended",
  };
  const sampleUtt: UtteranceRecord[] = [
    {
      id: "u1",
      meetingId: "m_byok",
      speaker: "Alice",
      text: "Ship on Friday",
      timestampMs: 1_750_000_000_000,
      relativeSec: 0,
      tag: "none",
      pinned: false,
    },
  ];

  const providers: Array<{ provider: ByokProvider; baseUrl: string; model: string }> = [
    { provider: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
    { provider: "anthropic", baseUrl: "https://api.anthropic.com/v1", model: "claude-3-5-sonnet-latest" },
    { provider: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/models/", model: "gemini-2.5-flash" },
    { provider: "ollama", baseUrl: "http://127.0.0.1:11434", model: "llama3.2" },
  ];

  const emptyPayloads = [
    null,
    [],
    {},
    "plain string",
    42,
    { choices: [{ message: { content: null } }] },
    { choices: [null] },
    { choices: [{ message: { content: [null, 123, { type: "thinking", text: "hidden" }, { type: "text", text: 99 }] } }] },
    { content: [null, { type: "thinking", text: "hidden" }, { type: "text", text: 123 }] },
    { candidates: [{ content: { parts: [null, { thought: true, text: "hidden" }, { text: 123 }] } }] },
    { message: { content: null } },
    { message: { content: ["not-a-string"] } },
  ];

  const testSecret = "myCustomSecretToken987654321XYZ";
  for (const p of providers) {
    const settings: ByokSettings = {
      provider: p.provider,
      baseUrl: p.baseUrl,
      apiKey: p.provider === "ollama" ? "" : testSecret,
      model: p.model,
      templateId: "executive",
    };

    for (const payload of emptyPayloads) {
      const f = (async () => new Response(JSON.stringify(payload), { status: 200 })) as typeof fetch;
      await assert.rejects(
        () => testByokConnection(settings, f),
        /empty summary response/i,
        `${p.provider} should reject payload ${JSON.stringify(payload)}`,
      );
    }

    // Huge 100KB error body with secret straddling the 240-char truncation boundary (starts at offset 230!)
    if (p.provider !== "ollama") {
      const hugeBody = `${"E".repeat(230)}${testSecret}${"Z".repeat(100_000)}`;
      const errFetch = (async () => new Response(hugeBody, { status: 500 })) as typeof fetch;
      await assert.rejects(
        () => generateByokSummary(baseMeeting, sampleUtt, settings, "en", errFetch),
        (err: Error) => {
          assert.equal(err.message.includes(testSecret), false, "Full secret leaked");
          assert.equal(err.message.includes(testSecret.slice(0, 10)), false, "Boundary-sliced secret prefix leaked!");
          assert.equal(err.message.includes(testSecret.slice(0, 6)), false, "Boundary-sliced 6-char secret leaked!");
          return true;
        },
      );
    }
  }

  // Gemini mixed thought:true + non-string + valid text parts + empty "models/" model rejection
  const mixedGeminiFetch = (async () =>
    new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                null,
                { thought: true, text: "Hidden CoT" },
                { text: 12345 },
                { thought: false, text: "Visible Part 1" },
                { text: "Visible Part 2" },
              ],
            },
          },
        ],
      }),
      { status: 200 },
    )) as typeof fetch;
  const gemText = await testByokConnection(
    {
      provider: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/models/?key=querySecret123",
      apiKey: testSecret,
      model: "gemini-2.5-flash",
      templateId: "executive",
    },
    mixedGeminiFetch,
  );
  assert.equal(gemText, "Visible Part 1\nVisible Part 2");

  await assert.rejects(
    () =>
      testByokConnection(
        {
          provider: "gemini",
          baseUrl: "https://generativelanguage.googleapis.com/v1beta",
          apiKey: testSecret,
          model: "models/",
          templateId: "executive",
        },
        mixedGeminiFetch,
      ),
    /Model name is required/i,
  );

  // C. Offline summarizer on 50KB CJK + 50KB EN pathological transcripts (<200ms, zero ReDoS)
  const bigCjkText = `${"私有化部署架构评审确认方案".repeat(1200)} 今天${" ".repeat(4000)} 12${" ".repeat(2000)}月`;
  const bigEnText = `${"We decided to ship enterprise privacy offline notes by ".repeat(900)} owner${" ".repeat(5000)}! by${" ".repeat(5000)}!`;
  const bigUtterances: UtteranceRecord[] = [
    {
      id: "u_cjk",
      meetingId: "m_big",
      speaker: "张经理",
      text: bigCjkText,
      timestampMs: 1_750_000_000_000,
      relativeSec: 5,
      tag: "none",
      pinned: false,
    },
    {
      id: "u_en",
      meetingId: "m_big",
      speaker: "Alice",
      text: bigEnText,
      timestampMs: 1_750_000_060_000,
      relativeSec: 65,
      tag: "none",
      pinned: false,
    },
  ];
  assert.ok(Buffer.byteLength(bigCjkText, "utf8") >= 50_000);
  assert.ok(Buffer.byteLength(bigEnText, "utf8") >= 50_000);

  const t0 = performance.now();
  const analysis = analyzeMeetingOffline(bigUtterances);
  const execOut = generateOfflineSummary(baseMeeting, bigUtterances, "executive", "en");
  const dt = performance.now() - t0;
  assert.ok(dt < 200, `100KB pathological offline summarizer took ${dt.toFixed(1)}ms (budget < 200ms)`);
  assert.ok(execOut.length > 50);
  assert.equal(execOut.includes("NaN"), false);
  const extraTemplates: SummaryTemplateId[] = ["actions", "followup-email", "bilingual"];
  for (const tpl of extraTemplates) {
    const out = generateOfflineSummary(baseMeeting, bigUtterances, tpl, "en");
    assert.ok(out.length > 50);
    assert.equal(out.includes("NaN"), false);
  }
  assert.ok(analysis.totalWords > 10_000);
});

// ============================================================================
// 6. meeting-db.ts backup fuzzing & concurrent transaction stress
// ============================================================================
test("Stress/Fuzz 6: meeting-db backup fuzzing (depth/proto/500-meetings/>25MB) & concurrent transaction invariants", async () => {
  // Deeply nested JSON (depth 25 -> depth limit error; depth 3000 -> clean syntax/stack error)
  const depth25 =
    '{"format":"mutejot-backup","version":1,"bundles":' +
    "[".repeat(25) +
    "1" +
    "]".repeat(25) +
    "}";
  assert.throws(() => parseMeetingBackupJson(depth25), /maximum nesting depth/i);

  const depth3000 = "[".repeat(3000) + "]".repeat(3000);
  assert.throws(() => parseMeetingBackupJson(depth3000), /Invalid JSON|maximum nesting depth/i);

  // Prototype pollution across __proto__, constructor, prototype at every level
  const protoPayloads = [
    '{"format":"mutejot-backup","version":1,"__proto__":{"polluted":1},"bundles":[]}',
    '{"format":"mutejot-backup","version":1,"bundles":[{"meeting":{"title":"x","prototype":{"polluted":1}},"utterances":[],"summaries":[]}]}',
    '{"format":"mutejot-backup","version":1,"bundles":[{"meeting":{"title":"x"},"utterances":[{"speaker":"a","text":"b","constructor":{"prototype":{"polluted":1}}}],"summaries":[]}]}',
    '{"format":"mutejot-backup","version":1,"bundles":[{"meeting":{"title":"x"},"utterances":[],"summaries":[{"markdown":"hi","__proto__":{"polluted":1}}]}]}',
  ];
  for (const p of protoPayloads) {
    assert.throws(() => parseMeetingBackupJson(p), /unsafe key/i);
  }
  assert.equal(({} as Record<string, unknown>).polluted, undefined, "Object.prototype was polluted!");

  // Mismatched meetingIds, duplicate IDs, negative/huge timestamps, BOM, lone surrogates
  const hostileBackup =
    "\uFEFF" +
    JSON.stringify({
      format: "mutejot-backup",
      version: 1,
      bundles: [
        {
          meeting: { id: "dup_id", title: "M1", startedAt: -999999, endedAt: 9e20 },
          utterances: [
            { id: "dup_u", meetingId: "wrong_m", speaker: "Alice\uD800", text: "Hi \uDC00", relativeSec: -50, timestampMs: -1 },
            { id: "dup_u", meetingId: "other_m", speaker: "alice", text: "Second", relativeSec: 9e9, timestampMs: 9e20 },
          ],
          summaries: [{ id: "dup_s", meetingId: "wrong_m", markdown: "Summary 1", createdAt: -10 }],
        },
        {
          meeting: { id: "dup_id", title: "M2", startedAt: 1_750_000_000_000, endedAt: 1_750_000_060_000 },
          utterances: [
            { id: "dup_u", meetingId: "wrong_m2", speaker: "Bob", text: "Hello", relativeSec: 12, timestampMs: 1_750_000_012_000 },
          ],
          summaries: [],
        },
      ],
    });
  const parsedHostile = parseMeetingBackupJson(hostileBackup);
  assert.equal(parsedHostile.length, 2);
  assert.notEqual(parsedHostile[0]!.meeting.id, parsedHostile[1]!.meeting.id);
  const allUttIds = new Set<string>();
  for (const b of parsedHostile) {
    assert.equal(Number.isFinite(b.meeting.startedAt), true);
    assert.equal(
      b.meeting.participants.length,
      new Set(b.meeting.participants.map((p) => p.toLowerCase())).size,
    );
    for (const u of b.utterances) {
      assert.equal(u.meetingId, b.meeting.id, "Utterance meetingId must be bound to parent bundle");
      assert.equal(allUttIds.has(u.id), false, "Duplicate utterance ID across backup import");
      allUttIds.add(u.id);
      assert.equal(LONE_SURROGATE_RE.test(u.text), false);
      assert.equal(LONE_SURROGATE_RE.test(u.speaker), false);
      assert.ok(u.relativeSec >= 0 && u.relativeSec <= 604_800);
    }
    for (const s of b.summaries) {
      assert.equal(s.meetingId, b.meeting.id, "Summary meetingId must be bound to parent bundle");
    }
  }

  // 500-meeting boundary payload succeeds cleanly; 501 rejected
  const makeBundleObj = (idx: number) => ({
    meeting: { id: `m_${idx}`, title: `Meeting ${idx}`, startedAt: 1_750_000_000_000 + idx * 1000 },
    utterances: [{ speaker: "Alice", text: `Line ${idx}`, relativeSec: 1 }],
    summaries: [],
  });
  const payload500 = JSON.stringify({
    format: "mutejot-backup",
    version: 1,
    bundles: Array.from({ length: 500 }, (_, i) => makeBundleObj(i)),
  });
  const t500 = performance.now();
  const res500 = parseMeetingBackupJson(payload500);
  assert.equal(res500.length, 500);
  assert.ok(performance.now() - t500 < 250, "500-meeting backup parse should stay fast");

  const payload501 = JSON.stringify({
    format: "mutejot-backup",
    version: 1,
    bundles: Array.from({ length: 501 }, (_, i) => makeBundleObj(i)),
  });
  assert.throws(() => parseMeetingBackupJson(payload501), /maximum meeting limit/i);

  // >25MB oversize rejection (fast pre-check without OOM)
  const oversize = "x".repeat(MAX_BACKUP_JSON_BYTES + 16);
  const tOver = performance.now();
  assert.throws(() => parseMeetingBackupJson(oversize), /maximum allowed size/i);
  assert.ok(performance.now() - tOver < 150, ">25MB oversize rejection should be fast");

  // renameSpeakerInUtterances edge invariant: nonexistent oldSpeaker is a strict no-op (never mutates unrelated case-variant)
  const sampleUtts: UtteranceRecord[] = [
    { id: "u1", meetingId: "m1", speaker: "bob", text: "One", timestampMs: 1_750_000_000_000, relativeSec: 1, tag: "none", pinned: false },
    { id: "u2", meetingId: "m1", speaker: "Carol", text: "Two", timestampMs: 1_750_000_005_000, relativeSec: 5, tag: "none", pinned: false },
  ];
  const ghostRename = renameSpeakerInUtterances(sampleUtts, "NonExistent", "Bob");
  assert.equal(ghostRename.changed.length, 0);
  assert.equal(ghostRename.utterances[0]!.speaker, "bob");

  // Concurrent IndexedDB transaction stress (`putMeetingAndUtterances`, `deleteUtteranceAndUpdateMeeting`, `deleteMeetingCascade`)
  const g = globalThis as Record<string, unknown>;
  const prevIdb = g.indexedDB;
  const prevKeyRange = g.IDBKeyRange;
  const stores: Record<string, Map<string, Record<string, unknown>>> = {
    meetings: new Map(),
    utterances: new Map(),
    summaries: new Map(),
  };
  let closeFakeDb = () => {};

  g.IDBKeyRange = { only: (v: unknown) => ({ only: v }) };
  g.indexedDB = {
    open() {
      const req: Record<string, unknown> = {};
      queueMicrotask(() => {
        const fakeDb = {
          onversionchange: null as (() => void) | null,
          onclose: null as (() => void) | null,
          close() {},
          transaction() {
            let pending = 0;
            const tx: Record<string, unknown> = {
              oncomplete: null,
              onerror: null,
              onabort: null,
              error: null,
              objectStore(storeName: string) {
                const map = stores[storeName]!;
                return {
                  put(val: Record<string, unknown>) {
                    map.set(String(val.id), { ...val });
                    pending++;
                    queueMicrotask(() => {
                      pending--;
                      if (pending === 0) (tx.oncomplete as (() => void) | null)?.();
                    });
                    return {};
                  },
                  delete(key: unknown) {
                    map.delete(String(key));
                    pending++;
                    queueMicrotask(() => {
                      pending--;
                      if (pending === 0) (tx.oncomplete as (() => void) | null)?.();
                    });
                    return {};
                  },
                  index(indexName: string) {
                    return {
                      getAllKeys(range: { only: string }) {
                        const keys = Array.from(map.values())
                          .filter((v) => indexName === "by_meetingId" && v.meetingId === range.only)
                          .map((v) => String(v.id));
                        const r: Record<string, unknown> = { result: keys, onsuccess: null };
                        pending++;
                        queueMicrotask(() => {
                          (r.onsuccess as (() => void) | null)?.();
                          pending--;
                          if (pending === 0) (tx.oncomplete as (() => void) | null)?.();
                        });
                        return r;
                      },
                    };
                  },
                };
              },
            };
            return tx;
          },
        };
        closeFakeDb = () => fakeDb.onclose?.();
        req.result = fakeDb;
        (req.onsuccess as (() => void) | null)?.();
      });
      return req;
    },
  };

  try {
    await openMeetingDb();
    const m: MeetingRecord = {
      id: "mtg_tx_1",
      title: "Concurrent TX",
      platform: "manual",
      url: "https://meet.google.com/abc?token=secret",
      startedAt: 1_750_000_000_000,
      endedAt: null,
      language: "en",
      participants: ["Alice"],
      utteranceCount: 20,
      wordCount: 40,
      tags: [],
      status: "live",
    };
    const utts: UtteranceRecord[] = Array.from({ length: 20 }, (_, i) => ({
      id: `u_tx_${i}`,
      meetingId: m.id,
      speaker: "Alice",
      text: `Utterance ${i}`,
      timestampMs: 1_750_000_000_000 + i * 1000,
      relativeSec: i,
      tag: "none",
      pinned: false,
    }));
    await putMeetingAndUtterances(m, utts);
    assert.equal(stores.utterances!.size, 20);
    assert.equal(stores.meetings!.get(m.id)?.url, "https://meet.google.com/abc");

    // Fire 10 concurrent utterance deletes + metadata updates
    let remaining = [...utts];
    const deletePromises: Promise<void>[] = [];
    for (let i = 0; i < 10; i++) {
      const targetId = `u_tx_${i}`;
      remaining = remaining.filter((u) => u.id !== targetId);
      const updatedMeeting = recomputeMeetingMetadata(m, remaining);
      deletePromises.push(deleteUtteranceAndUpdateMeeting(updatedMeeting, targetId));
    }
    await Promise.all(deletePromises);
    assert.equal(stores.utterances!.size, 10);
    assert.equal(stores.meetings!.get(m.id)?.utteranceCount, 10);

    // Cascade delete leaves zero orphans
    await deleteMeetingCascade(m.id);
    assert.equal(stores.meetings!.size, 0);
    assert.equal(stores.utterances!.size, 0);
  } finally {
    closeFakeDb();
    if (prevIdb === undefined) delete g.indexedDB;
    else g.indexedDB = prevIdb;
    if (prevKeyRange === undefined) delete g.IDBKeyRange;
    else g.IDBKeyRange = prevKeyRange;
  }
});

// ============================================================================
// 7. platform-adapters.ts hostile DOM stress
// ============================================================================
test("Stress/Fuzz 7: platform-adapters hostile DOM (nested text, duplicate/null/throwing nodes, colon-heavy URLs/IPv6/ports)", () => {
  // 1. Nested Meet text elements (outer & inner both match `.ygicle`) + duplicate block references must NOT duplicate caption text
  const innerSpan: QueryableNode = {
    textContent: "Ship the release today.",
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const outerTextDiv: QueryableNode = {
    textContent: "Ship the release today.",
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: (other: unknown) => other === innerSpan,
  };
  const spkNode: QueryableNode = {
    textContent: "Alice",
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const meetBlock: QueryableNode = {
    textContent: "Alice Ship the release today.",
    getAttribute: (n) => (n === "id" ? "mb_1" : null),
    querySelector: (sel) => (sel === ".NWpY1d" ? spkNode : null),
    querySelectorAll: (sel) => (sel === ".ygicle" ? [outerTextDiv, innerSpan, outerTextDiv] : []),
  };
  const meetDoc: DocumentLike = {
    textContent: "",
    querySelector: (sel) =>
      sel === ".a4cQT"
        ? {
            textContent: "",
            querySelector: () => null,
            // Duplicate block + null entry in mock ArrayLike
            querySelectorAll: (s) =>
              s === ".nMcdL"
                ? ([meetBlock, meetBlock, null as unknown as QueryableNode] as QueryableNode[])
                : [],
          }
        : null,
    querySelectorAll: () => [],
  };
  const meetRes = extractCaptionsFromDocument("google-meet", meetDoc);
  assert.equal(meetRes.containerFound, true);
  assert.equal(meetRes.captions.length, 1, "Duplicate block references must be deduplicated");
  assert.equal(
    meetRes.captions[0]!.text,
    "Ship the release today.",
    "Nested Meet text spans must NOT double the caption text",
  );

  // 2. Empty containers return containerFound=true, captions=[]
  for (const [platform, containerSel] of [
    ["google-meet", ".a4cQT"],
    ["microsoft-teams", '[data-tid="closed-captions-renderer"]'],
    ["zoom-web", ".live-transcription-subtitle__box"],
  ] as const) {
    const emptyContainerDoc: DocumentLike = {
      textContent: "",
      querySelector: (sel) =>
        sel === containerSel
          ? { textContent: "   ", querySelector: () => null, querySelectorAll: () => [] }
          : null,
      querySelectorAll: () => [],
    };
    const res = extractCaptionsFromDocument(platform, emptyContainerDoc);
    assert.equal(res.containerFound, true);
    assert.equal(res.captions.length, 0);
  }

  // 3. Throwing / non-DOM / cyclic contains mocks never crash
  const hostileNodeA: QueryableNode = {
    textContent: "Alice: Safe extraction",
    querySelector: () => {
      throw new Error("Detached DOM exception");
    },
    querySelectorAll: () => {
      throw new Error("Invalid selector");
    },
    contains: () => {
      throw new Error("contains failed");
    },
  };
  const hostileDoc: DocumentLike = {
    textContent: "",
    querySelector: (sel) =>
      sel === ".live-transcription-subtitle__box"
        ? {
            textContent: "Alice: Safe extraction",
            querySelector: () => null,
            querySelectorAll: (s) =>
              s === ".live-transcription-subtitle__item" ? [hostileNodeA] : [],
          }
        : null,
    querySelectorAll: () => [],
  };
  const hostileRes = extractCaptionsFromDocument("zoom-web", hostileDoc);
  assert.equal(hostileRes.captions.length, 1);
  assert.equal(hostileRes.captions[0]!.speaker, "Alice");
  assert.equal(hostileRes.captions[0]!.text, "Safe extraction");

  // 4. Colon-heavy URLs, URI schemes, IPv6, C++ ::, host:port & timestamps in fallback containers
  const colonPayloads = [
    "https://user:pass@example.com:8443/path:1",
    "mailto:hello@example.com is our contact",
    "Call tel:+1-555-0100 right now",
    "Open localhost:3000/api in browser",
    "Server example.com:8080/status is healthy",
    "IPv6 ::1 is local loopback",
    "Use std::vector<int> for storage",
    "At 10:30:00 we check ratio 16:9",
  ];
  for (const payload of colonPayloads) {
    const doc: DocumentLike = {
      textContent: "",
      querySelector: (sel) =>
        sel === ".live-transcription-subtitle__box"
          ? { textContent: payload, querySelector: () => null, querySelectorAll: () => [] }
          : null,
      querySelectorAll: () => [],
    };
    const res = extractCaptionsFromDocument("zoom-web", doc);
    assert.equal(res.captions.length, 1);
    assert.equal(res.captions[0]!.speaker, "Speaker", `Mis-extracted speaker on: ${payload}`);
    assert.equal(res.captions[0]!.text, normalizeCaptionText(payload));
  }
});

test("Stress/Fuzz 8: 10,000-line offline summary caps section output cleanly and completes fast", () => {
  const now = 1_760_000_000_000;
  const utterances: UtteranceRecord[] = Array.from({ length: 10_000 }, (_, i) => ({
    id: `utt_sum10k_${i}`,
    meetingId: "mtg_sum10k",
    speaker: i % 2 === 0 ? "Alice" : "张总",
    text:
      i % 2 === 0
        ? `Turn ${i}: We decided to ship step ${i}. Action: Alice will verify item ${i} before Friday.`
        : `第 ${i} 条：确认由张总在周五前完成部署方案？`,
    timestampMs: now + i * 2000,
    relativeSec: i * 2,
    tag: i % 5 === 0 ? "highlight" : "none",
    pinned: i % 5 === 0,
  }));
  const meeting: MeetingRecord = {
    id: "mtg_sum10k",
    title: "10k Summary Perf Test",
    platform: "google-meet",
    url: "",
    startedAt: now,
    endedAt: now + 20_000_000,
    language: "en",
    participants: ["Alice", "张总"],
    utteranceCount: utterances.length,
    wordCount: 200_000,
    tags: ["highlight"],
    status: "ended",
  };

  const t0 = performance.now();
  const enMd = generateOfflineSummary(meeting, utterances, "executive", "en");
  const zhMd = generateOfflineSummary(meeting, utterances, "followup-email", "zh-CN");
  const elapsed = performance.now() - t0;

  assert.ok(elapsed < 600, `10k offline summaries took ${elapsed.toFixed(1)}ms (>600ms)`);
  assert.ok(enMd.length < 40_000, `EN summary unexpectedly huge: ${enMd.length} chars`);
  assert.ok(zhMd.length < 40_000, `ZH email summary unexpectedly huge: ${zhMd.length} chars`);
  assert.equal(enMd.includes("more items"), true, "EN summary should note omitted overflow items");
  assert.equal(zhMd.includes("另有"), true, "ZH summary should note omitted overflow items");
});
