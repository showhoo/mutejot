import assert from "node:assert/strict";
import test from "node:test";
import {
  CaptionMerger,
  computeSpeakerStats,
  computeTextOverlap,
  countWords,
} from "../src/core/caption-merger.js";

test("CaptionMerger deduplicates rolling same-speaker prefix growth and tail revisions in-place", () => {
  const base = 1_700_000_000_000;
  const merger = new CaptionMerger({ meetingId: "mtg_1", startedAt: base });

  const r1 = merger.ingest({
    speaker: "Alice",
    text: "We need",
    timestampMs: base + 1000,
    nodeKey: "meet:1",
  });
  assert.equal(r1.action, "appended");

  const r2 = merger.ingest({
    speaker: "Alice",
    text: "We need to ship",
    timestampMs: base + 2500,
    nodeKey: "meet:1",
  });
  assert.equal(r2.action, "updated");

  const r3 = merger.ingest({
    speaker: "Alice",
    text: "We need to ship Friday",
    timestampMs: base + 4000,
    nodeKey: "meet:1",
  });
  assert.equal(r3.action, "updated");

  // Tail-word revision within 8s window
  const r4 = merger.ingest({
    speaker: "Alice",
    text: "We need to ship Monday",
    timestampMs: base + 5500,
    nodeKey: "meet:1",
  });
  assert.equal(r4.action, "updated");

  // Exact duplicate is ignored
  const r5 = merger.ingest({
    speaker: "Alice",
    text: "We need to ship Monday",
    timestampMs: base + 6000,
    nodeKey: "meet:1",
  });
  assert.equal(r5.action, "ignored");

  const list = merger.getUtterances();
  assert.equal(list.length, 1);
  assert.equal(list[0]!.text, "We need to ship Monday");
  assert.equal(list[0]!.relativeSec, 1);
});

test("CaptionMerger starts a new turn on speaker change or after 8s timeout", () => {
  const base = 1_700_000_000_000;
  const merger = new CaptionMerger({ meetingId: "mtg_2", startedAt: base });

  merger.ingest({ speaker: "Alice", text: "First point about roadmap.", timestampMs: base + 1000 });
  // Speaker switch -> new turn
  merger.ingest({ speaker: "Bob", text: "Sounds good to me.", timestampMs: base + 3000 });
  // Same speaker after > 8000ms -> new turn even if text is similar
  merger.ingest({ speaker: "Bob", text: "Also let us review pricing.", timestampMs: base + 15000 });

  const list = merger.getUtterances();
  assert.equal(list.length, 3);
  assert.deepEqual(merger.getParticipants(), ["Alice", "Bob"]);
});

test("CaptionMerger ignores stale truncated prefix without nodeKey and supports tagging", () => {
  const base = 1_700_000_000_000;
  const merger = new CaptionMerger({ meetingId: "mtg_3", startedAt: base });

  merger.ingest({
    speaker: "Maya",
    text: "Enterprise clients want strictly local offline notes",
    timestampMs: base + 1000,
  });
  const stale = merger.ingest({
    speaker: "Maya",
    text: "Enterprise clients",
    timestampMs: base + 2000,
  });
  assert.equal(stale.action, "ignored");

  const tagged = merger.tagLatest("highlight");
  assert.ok(tagged);
  assert.equal(tagged.tag, "highlight");
  assert.equal(tagged.pinned, true);

  const actioned = merger.tagUtterance(tagged.id, "action");
  assert.ok(actioned);
  assert.equal(actioned.tag, "action");
  assert.equal(actioned.pinned, false);
});

test("Word counting, overlap, and speaker share stats work across English and Chinese", () => {
  assert.equal(countWords("Ship v0.1.0 on Friday"), 4);
  assert.equal(countWords("明天前确认 v0.1.0 方案"), 8); // 7 CJK chars + 1 latin token
  assert.ok(computeTextOverlap("We need to ship Friday", "We need to ship Monday") >= 0.7);
  assert.ok(computeTextOverlap("我们决定周四发布", "我们决定周五发布") >= 0.7);

  const base = 1_700_000_000_000;
  const merger = new CaptionMerger({ meetingId: "mtg_stats", startedAt: base });
  merger.appendManual("Alice", "One two three four five six", "none", base + 1000);
  merger.appendManual("Bob", "Seven eight", "none", base + 6000);
  merger.appendManual("Alice", "Nine ten", "action", base + 10000);

  const stats = computeSpeakerStats(merger.getUtterances());
  assert.equal(stats.length, 2);
  assert.equal(stats[0]!.speaker, "Alice");
  assert.equal(stats[0]!.wordCount, 8);
  assert.equal(stats[0]!.sharePercent, 80);
  assert.equal(stats[1]!.speaker, "Bob");
  assert.equal(stats[1]!.wordCount, 2);
  assert.equal(stats[1]!.sharePercent, 20);
});
