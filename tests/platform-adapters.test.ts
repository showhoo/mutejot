import assert from "node:assert/strict";
import test from "node:test";
import {
  detectMeetingPlatform,
  extractCaptionsFromDocument,
  extractMeetingTitle,
  type DocumentLike,
  type QueryableNode,
} from "../src/content/platform-adapters.js";

function makeMockNode(opts: {
  text?: string;
  attrs?: Record<string, string>;
  map?: Record<string, QueryableNode[]>;
}): QueryableNode {
  const map = opts.map ?? {};
  const attrs = opts.attrs ?? {};
  return {
    textContent: opts.text ?? "",
    getAttribute(name: string) {
      return attrs[name] ?? null;
    },
    querySelector(selector: string) {
      const list = map[selector];
      return list && list.length > 0 ? list[0]! : null;
    },
    querySelectorAll(selector: string) {
      return map[selector] ?? [];
    },
  };
}

test("detectMeetingPlatform matches only Google Meet, Teams Web, and Zoom Web", () => {
  assert.equal(detectMeetingPlatform("https://meet.google.com/abc-defg-hij"), "google-meet");
  assert.equal(detectMeetingPlatform("https://teams.microsoft.com/v2/"), "microsoft-teams");
  assert.equal(detectMeetingPlatform("https://teams.live.com/meet/123"), "microsoft-teams");
  assert.equal(detectMeetingPlatform("https://us05web.zoom.us/wc/join/12345"), "zoom-web");
  assert.equal(detectMeetingPlatform("https://app.zoom.us/wc/home"), "zoom-web");
  assert.equal(detectMeetingPlatform("https://example.com/meet.google.com"), null);
  assert.equal(detectMeetingPlatform("not-a-url"), null);
});

test("extractMeetingTitle strips platform suffixes cleanly", () => {
  const doc1: DocumentLike = { ...makeMockNode({}), title: "Q3 Launch Sync - Google Meet" };
  assert.equal(extractMeetingTitle("google-meet", doc1), "Q3 Launch Sync");

  const doc2: DocumentLike = { ...makeMockNode({}), title: "Customer Review | Microsoft Teams" };
  assert.equal(extractMeetingTitle("microsoft-teams", doc2), "Customer Review");

  const doc3: DocumentLike = { ...makeMockNode({}), title: "Zoom" };
  assert.equal(extractMeetingTitle("zoom-web", doc3), "Zoom Meeting");
});

test("extractCaptionsFromDocument extracts Google Meet, Teams Web, and Zoom Web captions", () => {
  // 1. Google Meet
  const meetBlock = makeMockNode({
    attrs: { id: "b1" },
    map: {
      ".NWpY1d": [makeMockNode({ text: "Maya Lin" })],
      ".ygicle": [makeMockNode({ text: "We decided to ship on Thursday." })],
    },
  });
  const meetContainer = makeMockNode({ map: { ".nMcdL": [meetBlock] } });
  const meetDoc: DocumentLike = makeMockNode({
    map: { '[role="region"][aria-label*="Caption" i]': [meetContainer] },
  });

  const meetRes = extractCaptionsFromDocument("google-meet", meetDoc);
  assert.equal(meetRes.containerFound, true);
  assert.equal(meetRes.captions.length, 1);
  assert.equal(meetRes.captions[0]!.speaker, "Maya Lin");
  assert.equal(meetRes.captions[0]!.text, "We decided to ship on Thursday.");

  // 2. Microsoft Teams Web
  const teamsItem = makeMockNode({
    attrs: { "data-message-id": "t1" },
    map: {
      '[data-tid="author"]': [makeMockNode({ text: "David Park" })],
      '[data-tid="closed-caption-text"]': [makeMockNode({ text: "I will send the build notes by Friday." })],
    },
  });
  const teamsContainer = makeMockNode({
    map: { '[data-tid="closed-caption-item"]': [teamsItem] },
  });
  const teamsDoc: DocumentLike = makeMockNode({
    map: { '[data-tid="closed-captions-renderer"]': [teamsContainer] },
  });

  const teamsRes = extractCaptionsFromDocument("microsoft-teams", teamsDoc);
  assert.equal(teamsRes.containerFound, true);
  assert.equal(teamsRes.captions[0]!.speaker, "David Park");
  assert.equal(teamsRes.captions[0]!.text, "I will send the build notes by Friday.");

  // 3. Zoom Web
  const zoomItem = makeMockNode({
    attrs: { id: "z1" },
    map: {
      '[class*="speaker" i]': [makeMockNode({ text: "Elena Gomez:" })],
      ".live-transcription-subtitle__text": [makeMockNode({ text: "Dark mode contrast is verified." })],
    },
  });
  const zoomContainer = makeMockNode({
    map: { ".live-transcription-subtitle__item": [zoomItem] },
  });
  const zoomDoc: DocumentLike = makeMockNode({
    map: { ".live-transcription-subtitle__box": [zoomContainer] },
  });

  const zoomRes = extractCaptionsFromDocument("zoom-web", zoomDoc);
  assert.equal(zoomRes.containerFound, true);
  assert.equal(zoomRes.captions[0]!.speaker, "Elena Gomez");
  assert.equal(zoomRes.captions[0]!.text, "Dark mode contrast is verified.");

  // 4. Missing CC container returns containerFound=false
  const emptyDoc: DocumentLike = makeMockNode({});
  const offRes = extractCaptionsFromDocument("google-meet", emptyDoc);
  assert.equal(offRes.containerFound, false);
  assert.equal(offRes.captions.length, 0);
});
