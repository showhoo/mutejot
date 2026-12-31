import assert from "node:assert/strict";
import test from "node:test";
import { createSampleMeetingBundle } from "../src/core/transcript-parser.js";
import {
  filterMeetings,
  filterUtterances,
  parseMeetingBackupJson,
  serializeMeetingBackup,
} from "../src/storage/meeting-db.js";

test("Backup serializer round-trips meetings cleanly, strips URL tokens, and never exports API keys", () => {
  const demo = createSampleMeetingBundle("en");
  demo.meeting.url = "https://meet.google.com/abc-defg-hij?pwd=secret123&token=eyJabc&hs=1";

  // Simulate accidental stray secret field on an object
  const taintedMeeting = { ...demo.meeting, apiKey: "sk-must-never-export" } as typeof demo.meeting;
  const json = serializeMeetingBackup([{ ...demo, meeting: taintedMeeting }]);

  assert.equal(json.includes("sk-must-never-export"), false);
  assert.equal(json.includes("secret123"), false);
  assert.equal(json.includes("eyJabc"), false);
  assert.equal(json.includes("hs=1"), true);

  const restored = parseMeetingBackupJson(json);
  assert.equal(restored.length, 1);
  assert.equal(restored[0]!.meeting.title, demo.meeting.title);
  assert.equal(restored[0]!.utterances.length, demo.utterances.length);
  assert.equal(restored[0]!.meeting.url, "https://meet.google.com/abc-defg-hij?hs=1");
});

test("Backup importer rejects __proto__ / constructor prototype pollution, oversize payloads, and bad schemas", () => {
  const protoPayload = `{
    "format": "mutejot-backup",
    "version": 1,
    "bundles": [{
      "meeting": { "title": "Evil", "__proto__": { "polluted": true } },
      "utterances": [],
      "summaries": []
    }]
  }`;
  assert.throws(() => parseMeetingBackupJson(protoPayload), /unsafe key "__proto__"/i);

  const ctorPayload = `{
    "format": "mutejot-backup",
    "version": 1,
    "bundles": [{
      "meeting": { "title": "Evil", "constructor": { "prototype": { "x": 1 } } },
      "utterances": [],
      "summaries": []
    }]
  }`;
  assert.throws(() => parseMeetingBackupJson(ctorPayload), /unsafe key "constructor"/i);

  // Size cap guard
  const demo = createSampleMeetingBundle("en");
  const validJson = serializeMeetingBackup([demo]);
  assert.throws(() => parseMeetingBackupJson(validJson, 128), /maximum allowed size/i);

  // Wrong schema version
  assert.throws(
    () => parseMeetingBackupJson(JSON.stringify({ format: "other", version: 99, bundles: [] })),
    /Unsupported backup format/i,
  );
});

test("filterMeetings and filterUtterances filter accurately by query, platform, speaker, and tag", () => {
  const m1 = createSampleMeetingBundle("en");
  const m2 = createSampleMeetingBundle("zh-CN");
  m2.meeting.platform = "zoom-web";

  const onlyZoom = filterMeetings([m1.meeting, m2.meeting], { platform: "zoom-web" });
  assert.equal(onlyZoom.length, 1);
  assert.equal(onlyZoom[0]!.id, m2.meeting.id);

  const byQuery = filterMeetings([m1.meeting, m2.meeting], { query: "privacy" });
  assert.equal(byQuery.length, 1);
  assert.equal(byQuery[0]!.id, m1.meeting.id);

  const onlyActions = filterUtterances(m1.utterances, { tag: "action" });
  assert.ok(onlyActions.length >= 2);
  assert.ok(onlyActions.every((u) => u.tag === "action"));

  const bySpeaker = filterUtterances(m1.utterances, { speaker: "David Park (Eng)" });
  assert.ok(bySpeaker.length >= 2);
  assert.ok(bySpeaker.every((u) => u.speaker === "David Park (Eng)"));
});
