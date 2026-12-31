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
  tagName?: string;
  querySelector(selector: string): QueryableNode | null;
  querySelectorAll(selector: string): ArrayLike<QueryableNode>;
  getAttribute?(name: string): string | null;
  contains?(other: never): boolean;
  matches?(selector: string): boolean;
  parentElement?: QueryableNode | null;
  lastElementChild?: QueryableNode | null;
  children?: ArrayLike<QueryableNode>;
  contentDocument?: DocumentLike | null;
}

const SYSTEM_CAPTION_STATUS_RE =
  /^(?:.*?\bturned (?:on|off) live transcription\b.*|live transcription (?:is )?(?:on|off|enabled|disabled)\.?|closed captions? (?:are |is )?(?:on|off|enabled|disabled)\.?|.*(?:已开启|已关闭)(?:实时)?字幕.*|(?:实时)?字幕已(?:开启|关闭)[。.]?)$/i;

function isSystemCaptionStatus(text: string): boolean {
  return SYSTEM_CAPTION_STATUS_RE.test(text.trim());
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
  if (
    host === "teams.microsoft.com" ||
    host === "teams.cloud.microsoft" ||
    host === "teams.live.com"
  ) {
    return "microsoft-teams";
  }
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

  // Check in-page meeting title nodes when <title> is empty, generic, or just a Meet room code (`abc-defg-hij`)
  const isGenericOrCode =
    !cleaned ||
    /^google meet$|^microsoft teams$|^zoom$/i.test(cleaned) ||
    (platform === "google-meet" && /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/i.test(cleaned));
  if (isGenericOrCode) {
    const titleSelectors =
      platform === "google-meet"
        ? [".u6vdEc", "[data-meeting-title]"]
        : platform === "microsoft-teams"
          ? ['h2[data-tid="chat-title"] span', 'h2[data-tid="chat-title"]']
          : [];
    const inPageTitleEl = titleSelectors.length > 0 ? queryFirst(doc, titleSelectors) : null;
    const inPageTitle = normalizeCaptionText(inPageTitleEl?.textContent || "");
    if (inPageTitle && !/^google meet$|^microsoft teams$|^zoom$/i.test(inPageTitle)) {
      cleaned = inPageTitle;
    }
  }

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
// 1. Google Meet Adapter (aligned with TranscripTonic v3.4.5 & Sotto v0.5.2)
// ============================================================================
const MEET_STRICT_CONTAINER_SELECTORS = [
  '[role="region"][aria-label*="Caption" i]',
  '[role="region"][aria-label*="字幕"]',
  'div[jsname="dsyhDe"]',
  ".a4cQT",
  ".iOzk7",
  '[data-is-captions-container="true"]',
];

// Locale-independent fallbacks for non-EN/ZH Google Meet UIs — only accepted when containing real caption blocks
const MEET_GENERIC_REGION_SELECTORS = [
  'div[role="region"][tabindex="0"]',
  'div[aria-live="polite"][jscontroller]',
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
  ".bh44bd",
  ".iTTPOb",
];

function extractGoogleMeetCaptions(doc: DocumentLike): CaptionExtractionResult {
  let container = queryFirst(doc, MEET_STRICT_CONTAINER_SELECTORS);
  let matchedGenericRegion = false;

  if (!container) {
    for (const sel of MEET_GENERIC_REGION_SELECTORS) {
      let candidates: QueryableNode[] = [];
      try {
        const list = Array.from(doc.querySelectorAll(sel)).filter(
          (n): n is QueryableNode => Boolean(n && typeof n === "object"),
        );
        if (list.length > 0) {
          candidates = list;
        } else {
          const single = doc.querySelector(sel);
          if (single && typeof single === "object") candidates = [single];
        }
      } catch {
        candidates = [];
      }
      const withBlocks = candidates.find(
        (cand) => queryAllFirstMatch(cand, MEET_BLOCK_SELECTORS).length > 0,
      );
      if (withBlocks) {
        container = withBlocks;
        matchedGenericRegion = true;
        break;
      }
    }
  }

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
      } else if (
        block.lastElementChild &&
        block.lastElementChild !== speakerEl &&
        !nodeContains(block.lastElementChild, speakerEl) &&
        !nodeContains(speakerEl, block.lastElementChild)
      ) {
        // Anti-rot structural fallback: Meet blocks render [header: avatar+name][text]
        rawText = normalizeCaptionText(block.lastElementChild.textContent || "");
      } else {
        const full = normalizeCaptionText(block.textContent || "");
        const spkClean = normalizeCaptionText(rawSpeaker);
        rawText =
          spkClean && full.startsWith(spkClean)
            ? full.slice(spkClean.length).replace(/^[:：\s]+/, "").trim()
            : full;
      }

      const text = normalizeCaptionText(rawText);
      if (!text || isSystemCaptionStatus(text)) continue;

      captions.push({
        speaker: normalizeSpeakerName(rawSpeaker || "Speaker"),
        text,
        nodeKey: getStableNodeKey(block, "meet"),
      });
    }
  } else if (!matchedGenericRegion) {
    // Fallback if Meet renders plain text directly inside a confirmed caption region
    const fallbackText = normalizeCaptionText(container.textContent || "");
    if (fallbackText && !isSystemCaptionStatus(fallbackText)) {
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
// 2. Microsoft Teams Web Adapter (2026 Redesign + teams.cloud.microsoft aligned)
// ============================================================================
const TEAMS_CONTAINER_SELECTORS = [
  // Exact priority order (2026 redesign first; avoids matching toolbar toggle buttons)
  '[data-tid="closed-caption-renderer-wrapper"]',
  '[data-tid="closed-caption-v2-virtual-list-content"]',
  '[data-tid="closed-caption-v2-window-wrapper"]',
  '[data-tid="closed-captions-v2-renderer"]',
  '[data-tid="closed-captions-renderer"]',
  '[aria-live="polite"][class*="caption" i]',
  '[role="region"][aria-label*="Caption" i]',
  '[role="region"][aria-label*="字幕"]',
];

const TEAMS_ITEM_SELECTORS = [
  ".fui-ChatMessageCompact",
  '[data-tid="closed-caption-chat-message"]',
  '[data-tid="closed-caption-item"]',
  '[class*="fui-ChatMessage"]',
  ".ui-chat__item",
  '[role="listitem"]',
];

const TEAMS_SPEAKER_SELECTORS = [
  '[data-tid="author"]',
  '[data-tid="closed-caption-author"]',
  ".ui-chat__message__author",
  '[class*="author" i]',
];

const TEAMS_TEXT_SELECTORS = [
  '[data-tid="closed-caption-text"]',
  '[data-tid="closed-caption-v2-text"]',
  '[class*="caption-text" i]',
];

function findTeamsCaptionsContainer(doc: DocumentLike): QueryableNode | null {
  const direct = queryFirst(doc, TEAMS_CONTAINER_SELECTORS);
  if (direct) return direct;
  // Anti-rot fallback (Zerg00s v5.0.0): anchor on real caption text and walk up to outermost wrapper
  const textEl = queryFirst(doc, TEAMS_TEXT_SELECTORS);
  let container: QueryableNode | null = null;
  for (let cur = textEl?.parentElement ?? null; cur; cur = cur.parentElement ?? null) {
    try {
      if (cur.matches?.('[data-tid*="closed-caption"]')) {
        container = cur;
      }
    } catch {
      // ignore
    }
  }
  return container ?? textEl?.parentElement ?? null;
}

function extractTeamsCaptions(doc: DocumentLike): CaptionExtractionResult {
  const container = findTeamsCaptionsContainer(doc);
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
      if (!text || isSystemCaptionStatus(text)) continue;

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
      if (!text || isSystemCaptionStatus(text)) continue;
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
// 3. Zoom Web Client Adapter (#webclient iframe + Full Transcript Panel + 2026 Overlay)
// ============================================================================
const ZOOM_PANEL_CONTAINER_SELECTORS = [
  "#full-transcription",
  ".lt-full-transcript",
];

const ZOOM_PANEL_ITEM_SELECTORS = [
  ".lt-full-transcript__item",
  '[class*="full-transcript__item" i]',
  '[role="listitem"]',
];

const ZOOM_PANEL_TEXT_SELECTORS = [
  '[class*="msg" i]',
  '[class*="text" i]',
  "p",
];

const ZOOM_CONTAINER_SELECTORS = [
  ".live-transcription-subtitle__box",
  "#live-transcription-subtitle",
  '[class*="live-transcription-subtitle" i]',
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

/**
 * Resolves the active Zoom meeting document: on `app.zoom.us/wc/*`, the meeting UI
 * renders inside a same-origin `<iframe id="webclient">`. Falls back safely to `doc`.
 */
export function resolveZoomDocument(doc: DocumentLike): DocumentLike {
  try {
    const iframe = doc.querySelector("#webclient");
    const inner = iframe?.contentDocument;
    if (inner && typeof inner.querySelector === "function") {
      return inner;
    }
  } catch {
    // Cross-origin iframe — fall back to top document
  }
  return doc;
}

function extractZoomOverlaySpeaker(
  container: QueryableNode,
  textNode: QueryableNode,
): string {
  const host = container.querySelector("#live-transcription-subtitle") ?? container;
  const children = host.children ? Array.from(host.children) : [];
  for (const child of children) {
    if (child === textNode || nodeContains(child, textNode)) break;
    const tag = (child.tagName || "").toUpperCase();
    if (tag === "IMG") {
      const alt = normalizeCaptionText(
        child.getAttribute?.("alt") || child.getAttribute?.("aria-label") || "",
      );
      if (alt) return alt;
    } else {
      const txt = normalizeCaptionText(child.textContent || "");
      if (txt && txt.length <= 42) return txt;
    }
  }
  return "";
}

function extractZoomCaptions(doc: DocumentLike): CaptionExtractionResult {
  const targetDoc = resolveZoomDocument(doc);

  // 1. Prefer Full Transcript side panel when open (retains full speaker history)
  const panel = queryFirst(targetDoc, ZOOM_PANEL_CONTAINER_SELECTORS);
  if (panel) {
    const panelItems = deduplicateNestedNodes(queryAllFirstMatch(panel, ZOOM_PANEL_ITEM_SELECTORS));
    const captions: ExtractedCaption[] = [];
    let lastSpeaker = "Speaker";
    for (const item of panelItems) {
      const speakerEl = queryFirst(item, ZOOM_SPEAKER_SELECTORS);
      const rawSpeaker = normalizeCaptionText(speakerEl?.textContent || "");
      let textEl: QueryableNode | null = null;
      for (const sel of ZOOM_PANEL_TEXT_SELECTORS) {
        let candidates: QueryableNode[] = [];
        try {
          candidates = Array.from(item.querySelectorAll(sel));
        } catch {
          candidates = [];
        }
        const found = candidates.find(
          (node) =>
            node !== speakerEl &&
            !nodeContains(speakerEl, node) &&
            !nodeContains(node, speakerEl),
        );
        if (found) {
          textEl = found;
          break;
        }
      }
      let speaker = rawSpeaker;
      let text = normalizeCaptionText(textEl?.textContent || "");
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
      if (!text || isSystemCaptionStatus(text)) continue;
      if (speaker) lastSpeaker = speaker;
      captions.push({
        speaker: normalizeSpeakerName(speaker || lastSpeaker),
        text,
        nodeKey: getStableNodeKey(item, "zoom-panel"),
      });
    }
    if (captions.length > 0) {
      return { platform: "zoom-web", containerFound: true, captions };
    }
  }

  // 2. Live rolling subtitle overlay (`.live-transcription-subtitle__box` / `#live-transcription-subtitle`)
  const container = queryFirst(targetDoc, ZOOM_CONTAINER_SELECTORS);
  if (!container) {
    return { platform: "zoom-web", containerFound: Boolean(panel), captions: [] };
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
          if (parsed.speaker !== "Speaker") {
            speaker = speaker || parsed.speaker;
            text = parsed.text;
          } else {
            text = full;
          }
        }
      }

      // 2026 Zoom overlay fallback: sibling <img alt> or initials bubble (`<span>DS</span>`) before `.live-transcription-subtitle__item`
      if (!speaker) {
        speaker = extractZoomOverlaySpeaker(container, item);
      }

      if (!text || isSystemCaptionStatus(text)) continue;
      captions.push({
        speaker: normalizeSpeakerName(speaker || "Speaker"),
        text,
        nodeKey: getStableNodeKey(item, "zoom"),
      });
    }
  } else {
    const raw = normalizeCaptionText(container.textContent || "");
    if (raw && !isSystemCaptionStatus(raw)) {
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
