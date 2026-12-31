/**
 * Multi-Platform Live Caption DOM Adapters (`src/content/platform-adapters.ts`).
 *
 * Resilient selector fallback chains for:
 *  1. Google Meet (`https://meet.google.com/*`)
 *  2. Microsoft Teams Web (`https://teams.microsoft.com/*`, `https://teams.live.com/*`)
 *  3. Zoom Web Client (`https://*.zoom.us/*`, `https://app.zoom.us/*`)
 *
 * Pure DOM queries — testable both in Node with mock DOM trees and in live Blink/Gecko browsers.
 */
import { normalizeCaptionText, normalizeSpeakerName } from "../core/caption-merger.js";
import { safeSlice } from "../shared/dom-safe.js";
import type {
  CaptionExtractionResult,
  ExtractedCaption,
  MeetingPlatform,
} from "../shared/types.js";

/** Minimal DOM-like interface so adapters work seamlessly with real DOM and lightweight test mocks. */
export interface QueryableNode {
  textContent: string | null;
  querySelector(selector: string): QueryableNode | null;
  querySelectorAll(selector: string): ArrayLike<QueryableNode>;
  getAttribute?(name: string): string | null;
  contains?(other: never): boolean;
}

function nodeContains(
  parent: QueryableNode | null | undefined,
  child: QueryableNode | null | undefined,
): boolean {
  if (!parent || !child || typeof parent.contains !== "function") return false;
  try {
    return Boolean((parent.contains as (other: QueryableNode) => boolean).call(parent, child));
  } catch {
    return false;
  }
}

export interface DocumentLike extends QueryableNode {
  title?: string;
}

export function detectMeetingPlatform(rawUrl: string): MeetingPlatform | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "meet.google.com") return "google-meet";
  if (host === "teams.microsoft.com" || host === "teams.live.com") return "microsoft-teams";
  if (host === "app.zoom.us" || host === "zoom.us" || host.endsWith(".zoom.us")) {
    return "zoom-web";
  }
  return null;
}

export function extractMeetingTitle(platform: MeetingPlatform, doc: DocumentLike): string {
  const raw = normalizeCaptionText(doc.title || "");
  let cleaned = raw
    .replace(/\s*[-|–—]\s*(?:Google Meet|Microsoft Teams|Zoom(?:\s+Workplace)?)\s*$/i, "")
    .replace(/^Meet\s*[-–—]\s*/i, "")
    .trim();

  if (!cleaned || /^google meet$|^microsoft teams$|^zoom$/i.test(cleaned)) {
    const fallbackMap: Record<MeetingPlatform, string> = {
      "google-meet": "Google Meet Call",
      "microsoft-teams": "Microsoft Teams Call",
      "zoom-web": "Zoom Meeting",
      manual: "Manual Meeting Note",
      imported: "Imported Transcript",
    };
    cleaned = fallbackMap[platform];
  }
  return safeSlice(cleaned, 120);
}

const nodeKeyMap = new WeakMap<object, string>();
let nextNodeKeySeq = 1;

function getStableNodeKey(node: QueryableNode, prefix: string): string {
  const explicitId = node.getAttribute?.("data-message-id") || node.getAttribute?.("id");
  if (explicitId) return `${prefix}:${explicitId}`;
  const existing = nodeKeyMap.get(node as object);
  if (existing) return existing;
  const fresh = `${prefix}:${nextNodeKeySeq++}`;
  nodeKeyMap.set(node as object, fresh);
  return fresh;
}

function queryFirst(root: QueryableNode, selectors: readonly string[]): QueryableNode | null {
  for (const sel of selectors) {
    try {
      const found = root.querySelector(sel);
      if (found && typeof found === "object") return found;
    } catch {
      // ignore unsupported selector
    }
  }
  return null;
}

function queryAllFirstMatch(root: QueryableNode, selectors: readonly string[]): QueryableNode[] {
  for (const sel of selectors) {
    try {
      const list = Array.from(root.querySelectorAll(sel)).filter(
        (node): node is QueryableNode => Boolean(node && typeof node === "object"),
      );
      if (list.length > 0) return list;
    } catch {
      // ignore
    }
  }
  return [];
}

function deduplicateNestedNodes(nodes: readonly QueryableNode[]): QueryableNode[] {
  const unique = Array.from(
    new Set(nodes.filter((node): node is QueryableNode => Boolean(node && typeof node === "object"))),
  );
  return unique.filter(
    (node) => !unique.some((other) => other !== node && nodeContains(other, node)),
  );
}

function parseColonCaption(raw: string): { speaker: string; text: string } {
  const clean = normalizeCaptionText(raw);
  const m = /^([^:：\n]{1,42})([:：])(\s*)(.+)$/.exec(clean);
  if (m && m[1] && m[4]) {
    const candidateSpeaker = m[1].trim();
    const colon = m[2]!;
    const sepSpace = m[3] ?? "";
    const candidateText = normalizeCaptionText(m[4]);
    const isUrl = candidateText.startsWith("//") || /^https?$/i.test(candidateSpeaker);
    const isDoubleColon = colon === ":" && !sepSpace && candidateText.startsWith(":");
    const isUriScheme =
      colon === ":" &&
      !sepSpace &&
      /(?:^|\s)(?:https?|ftps?|wss?|mailto|tel|urn|data|file|about)$/i.test(candidateSpeaker);
    const isHostPort =
      colon === ":" &&
      !sepSpace &&
      /[A-Za-z0-9.-]$/.test(candidateSpeaker) &&
      /^\d{2,5}(?:[/?#\s,.)]|$)/.test(candidateText);
    const isClockOrRatio =
      colon === ":" && !sepSpace && /\d$/.test(candidateSpeaker) && /^\d/.test(candidateText);
    const isNumericPrefix = /^\d{1,3}$/.test(candidateSpeaker);
    if (
      candidateSpeaker &&
      candidateText &&
      !isUrl &&
      !isDoubleColon &&
      !isUriScheme &&
      !isHostPort &&
      !isClockOrRatio &&
      !isNumericPrefix &&
      candidateSpeaker.split(/\s+/).length <= 5
    ) {
      return { speaker: normalizeSpeakerName(candidateSpeaker), text: candidateText };
    }
  }
  return { speaker: "Speaker", text: clean };
}

// ============================================================================
// 1. Google Meet Adapter
// ============================================================================
const MEET_CONTAINER_SELECTORS = [
  '[role="region"][aria-label*="Caption" i]',
  '[role="region"][aria-label*="字幕"]',
  'div[jsname="dsyhDe"]',
  ".a4cQT",
  ".iOzk7",
  '[data-is-captions-container="true"]',
];

const MEET_BLOCK_SELECTORS = [
  ".nMcdL",
  ".TBMuR",
  'div[jsname="tgaKEf"]',
  ".bh44bd",
  "[data-sender-name]",
];

const MEET_SPEAKER_SELECTORS = [
  ".NWpY1d",
  ".KcIKyf",
  ".zs7s8d",
  ".jxFHg",
  "[data-sender-name]",
  '[class*="speaker" i]',
];

const MEET_TEXT_SELECTORS = [
  ".ygicle",
  ".VbkSUe",
  ".CNusmb",
  'div[jsname="YSxPC"]',
  'span[jsname="YSxPC"]',
];

function extractGoogleMeetCaptions(doc: DocumentLike): CaptionExtractionResult {
  const container = queryFirst(doc, MEET_CONTAINER_SELECTORS);
  if (!container) {
    return { platform: "google-meet", containerFound: false, captions: [] };
  }

  const blocks = deduplicateNestedNodes(queryAllFirstMatch(container, MEET_BLOCK_SELECTORS));
  const captions: ExtractedCaption[] = [];

  if (blocks.length > 0) {
    for (const block of blocks) {
      const speakerEl = queryFirst(block, MEET_SPEAKER_SELECTORS);
      const speakerAttr = block.getAttribute?.("data-sender-name") || speakerEl?.getAttribute?.("data-sender-name");
      const rawSpeaker = speakerAttr || speakerEl?.textContent || "";

      const textEls = deduplicateNestedNodes(queryAllFirstMatch(block, MEET_TEXT_SELECTORS));
      let rawText = "";
      if (textEls.length > 0) {
        rawText = textEls.map((n) => normalizeCaptionText(n.textContent || "")).filter(Boolean).join(" ");
      } else {
        const full = normalizeCaptionText(block.textContent || "");
        const spkClean = normalizeCaptionText(rawSpeaker);
        rawText =
          spkClean && full.startsWith(spkClean)
            ? full.slice(spkClean.length).replace(/^[:：\s]+/, "").trim()
            : full;
      }

      const text = normalizeCaptionText(rawText);
      if (!text) continue;

      captions.push({
        speaker: normalizeSpeakerName(rawSpeaker || "Speaker"),
        text,
        nodeKey: getStableNodeKey(block, "meet"),
      });
    }
  } else {
    // Fallback if Meet renders plain text directly inside region
    const fallbackText = normalizeCaptionText(container.textContent || "");
    if (fallbackText) {
      const parsed = parseColonCaption(fallbackText);
      captions.push({
        speaker: parsed.speaker,
        text: parsed.text,
        nodeKey: getStableNodeKey(container, "meet-root"),
      });
    }
  }

  return { platform: "google-meet", containerFound: true, captions };
}

// ============================================================================
// 2. Microsoft Teams Web Adapter
// ============================================================================
const TEAMS_CONTAINER_SELECTORS = [
  '[data-tid="closed-captions-renderer"]',
  '[data-tid="closed-caption-v2-window-wrapper"]',
  '[data-tid="closed-captions-v2-renderer"]',
  '[aria-live="polite"][class*="caption" i]',
  '[role="region"][aria-label*="Caption" i]',
];

const TEAMS_ITEM_SELECTORS = [
  '[data-tid="closed-caption-item"]',
  '[class*="fui-ChatMessage"]',
  ".ui-chat__item",
  '[role="listitem"]',
];

const TEAMS_SPEAKER_SELECTORS = [
  '[data-tid="author"]',
  '[data-tid="closed-caption-author"]',
  '[class*="author" i]',
];

const TEAMS_TEXT_SELECTORS = [
  '[data-tid="closed-caption-text"]',
  '[data-tid="closed-caption-v2-text"]',
  '[class*="caption-text" i]',
];

function extractTeamsCaptions(doc: DocumentLike): CaptionExtractionResult {
  const container = queryFirst(doc, TEAMS_CONTAINER_SELECTORS);
  if (!container) {
    return { platform: "microsoft-teams", containerFound: false, captions: [] };
  }

  const items = deduplicateNestedNodes(queryAllFirstMatch(container, TEAMS_ITEM_SELECTORS));
  const captions: ExtractedCaption[] = [];

  if (items.length > 0) {
    for (const item of items) {
      const speakerEl = queryFirst(item, TEAMS_SPEAKER_SELECTORS);
      const textEl = queryFirst(item, TEAMS_TEXT_SELECTORS);
      const rawSpeaker = speakerEl?.textContent || "";
      let rawText = textEl?.textContent || "";
      if (!rawText) {
        const full = normalizeCaptionText(item.textContent || "");
        const spkClean = normalizeCaptionText(rawSpeaker);
        rawText =
          spkClean && full.startsWith(spkClean)
            ? full.slice(spkClean.length).replace(/^[:：\s]+/, "").trim()
            : full;
      }
      const text = normalizeCaptionText(rawText);
      if (!text) continue;

      captions.push({
        speaker: normalizeSpeakerName(rawSpeaker || "Speaker"),
        text,
        nodeKey: getStableNodeKey(item, "teams"),
      });
    }
  } else {
    // Teams sometimes renders flat pairs of author + closed-caption-text directly
    const textEls = deduplicateNestedNodes(queryAllFirstMatch(container, TEAMS_TEXT_SELECTORS));
    const speakerEls = deduplicateNestedNodes(queryAllFirstMatch(container, TEAMS_SPEAKER_SELECTORS));
    for (let i = 0; i < textEls.length; i++) {
      const tNode = textEls[i]!;
      const text = normalizeCaptionText(tNode.textContent || "");
      if (!text) continue;
      const speaker = normalizeSpeakerName(speakerEls[i]?.textContent || "Speaker");
      captions.push({
        speaker,
        text,
        nodeKey: getStableNodeKey(tNode, "teams-flat"),
      });
    }
  }

  return { platform: "microsoft-teams", containerFound: true, captions };
}

// ============================================================================
// 3. Zoom Web Client Adapter
// ============================================================================
const ZOOM_CONTAINER_SELECTORS = [
  ".live-transcription-subtitle__box",
  '[class*="caption-window" i]',
  '[class*="transcript-list" i]',
  '[id*="live-transcription" i]',
  '[aria-live="polite"][class*="subtitle" i]',
];

const ZOOM_ITEM_SELECTORS = [
  ".live-transcription-subtitle__item",
  '[class*="transcript-item" i]',
  '[class*="caption-item" i]',
  '[role="listitem"]',
];

const ZOOM_SPEAKER_SELECTORS = [
  '[class*="speaker" i]',
  '[class*="author" i]',
  '[class*="user-name" i]',
  '[class*="name" i]',
];

const ZOOM_TEXT_SELECTORS = [
  ".live-transcription-subtitle__text",
  '[class*="caption-text" i]',
  '[class*="transcript-text" i]',
  "span",
  "p",
];

function extractZoomCaptions(doc: DocumentLike): CaptionExtractionResult {
  const container = queryFirst(doc, ZOOM_CONTAINER_SELECTORS);
  if (!container) {
    return { platform: "zoom-web", containerFound: false, captions: [] };
  }

  const items = deduplicateNestedNodes(queryAllFirstMatch(container, ZOOM_ITEM_SELECTORS));
  const captions: ExtractedCaption[] = [];

  if (items.length > 0) {
    for (const item of items) {
      const speakerEl = queryFirst(item, ZOOM_SPEAKER_SELECTORS);
      const rawSpeaker = normalizeCaptionText(speakerEl?.textContent || "");

      // Find the first text node that is neither speakerEl itself nor nested inside/wrapping speakerEl
      let textEl: QueryableNode | null = null;
      for (const sel of ZOOM_TEXT_SELECTORS) {
        let candidates: QueryableNode[] = [];
        try {
          candidates = Array.from(item.querySelectorAll(sel));
        } catch {
          candidates = [];
        }
        const match = candidates.find(
          (node) =>
            node !== speakerEl &&
            !nodeContains(speakerEl, node) &&
            !nodeContains(node, speakerEl),
        );
        if (match) {
          textEl = match;
          break;
        }
      }

      let speaker = rawSpeaker;
      let text = "";

      if (textEl) {
        text = normalizeCaptionText(textEl.textContent || "");
      }
      if (!text) {
        const full = normalizeCaptionText(item.textContent || "");
        if (speaker && full.startsWith(speaker)) {
          text = full.slice(speaker.length).replace(/^[:：\s]+/, "").trim();
        } else {
          const parsed = parseColonCaption(full);
          speaker = speaker || parsed.speaker;
          text = parsed.text;
        }
      }

      if (!text) continue;
      captions.push({
        speaker: normalizeSpeakerName(speaker || "Speaker"),
        text,
        nodeKey: getStableNodeKey(item, "zoom"),
      });
    }
  } else {
    const raw = normalizeCaptionText(container.textContent || "");
    if (raw) {
      const parsed = parseColonCaption(raw);
      captions.push({
        speaker: parsed.speaker,
        text: parsed.text,
        nodeKey: getStableNodeKey(container, "zoom-root"),
      });
    }
  }

  return { platform: "zoom-web", containerFound: true, captions };
}

/**
 * Extracts active live captions from the current meeting document for the given platform.
 */
export function extractCaptionsFromDocument(
  platform: MeetingPlatform,
  doc: DocumentLike,
): CaptionExtractionResult {
  if (platform === "google-meet") return extractGoogleMeetCaptions(doc);
  if (platform === "microsoft-teams") return extractTeamsCaptions(doc);
  if (platform === "zoom-web") return extractZoomCaptions(doc);
  return { platform, containerFound: false, captions: [] };
}
