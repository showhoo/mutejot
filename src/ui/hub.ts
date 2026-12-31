/**
 * Full-Page Local Meeting Vault & Summary Workbench (`src/ui/hub.ts`).
 *
 * - Left pane: Meeting search, platform filter, + Manual Note, Load Demo, Import (.srt/.vtt/.txt/.mutejot.json).
 * - Center pane: Editable title, speaker & tag filter, live/saved transcript stream with 1-click tags,
 *   and `:user-invalid` validated inline manual note composer.
 * - Right pane: 5 zero-dependency offline exporters via `<a download>` Blob URL (zero `downloads` permission!),
 *   Speaker Share bars, 100% Offline Instant Summary (default), and optional BYOK AI direct client
 *   with synchronous `permissions.request` for the configured endpoint origin only.
 */
import { generateByokSummary, generateOfflineSummary } from "../ai/summarizer.js";
import { computeSpeakerStats, countWords } from "../core/caption-merger.js";
import { createSampleMeetingBundle, parseTranscriptText } from "../core/transcript-parser.js";
import { buildMeetingDocx } from "../export/docx-exporter.js";
import { exportInteractiveHtml } from "../export/html-exporter.js";
import { exportMarkdown } from "../export/markdown-exporter.js";
import { exportSrt, exportVtt } from "../export/srt-vtt-exporter.js";
import {
  clearChildren,
  el,
  maskApiKey,
  renderMarkdownToFragment,
  slugifyFilename,
} from "../shared/dom-safe.js";
import {
  detectDefaultLanguage,
  getPlatformLabel,
  getTagIcon,
  getTagLabel,
  SUMMARY_TEMPLATES,
  t,
} from "../shared/i18n.js";
import {
  applyThemeToDocument,
  bindAccessibleValidation,
  copyTextToClipboard,
  createDefaultByokSettings,
  cycleThemePreference,
  DEFAULT_BYOK_ENDPOINTS,
  downloadBlobViaAnchor,
  ext,
  extractOriginPattern,
  formatThemeButtonLabel,
  loadByokSettings,
  loadLanguagePreference,
  loadThemePreference,
  requestOriginPermissionSync,
  saveByokSettings,
  saveLanguagePreference,
  saveThemePreference,
  sendRuntimeMessage,
  subscribeThemePreference,
} from "../shared/platform.js";
import {
  createId,
  formatDuration,
  formatRelativeTime,
  type ActiveSessionState,
  type ByokProvider,
  type ByokSettings,
  type MeetingBundle,
  type MeetingPlatform,
  type MeetingRecord,
  type RuntimeMessage,
  type SummaryRecord,
  type SummaryTemplateId,
  type ThemePreference,
  type UiLanguage,
  type UtteranceRecord,
  type UtteranceTag,
} from "../shared/types.js";
import {
  deleteMeetingCascade,
  filterMeetings,
  filterUtterances,
  getMeetingBundle,
  listMeetings,
  parseMeetingBackupJson,
  putMeeting,
  putMeetingAndUtterance,
  putSummary,
  putUtterance,
  saveMeetingBundle,
  serializeMeetingBackup,
} from "../storage/meeting-db.js";

let currentLang: UiLanguage = detectDefaultLanguage();
let currentTheme: ThemePreference = "auto";
let byokSettings: ByokSettings = createDefaultByokSettings("openai");
let meetings: MeetingRecord[] = [];
let selectedMeetingId: string | null = null;
let selectedBundle: MeetingBundle | null = null;
let activeState: ActiveSessionState | null = null;

let meetingSearchQuery = "";
let platformFilter: MeetingPlatform | "all" = "all";
let uttSearchQuery = "";
let speakerFilter = "all";
let tagFilter: UtteranceTag | "all" = "all";
let summaryMode: "offline" | "byok" = "offline";
let summaryTemplateId: SummaryTemplateId = "executive";
let isGenerating = false;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let refreshSeq = 0;

// DOM References
const brandTitle = document.getElementById("hub-brand-title")!;
const brandSub = document.getElementById("hub-brand-sub")!;
const liveBadge = document.getElementById("hub-live-badge")!;
const liveText = document.getElementById("hub-live-text")!;
const btnByok = document.getElementById("hub-btn-byok") as HTMLButtonElement;
const btnLang = document.getElementById("hub-btn-lang") as HTMLButtonElement;
const btnTheme = document.getElementById("hub-btn-theme") as HTMLButtonElement;

const btnNew = document.getElementById("hub-btn-new") as HTMLButtonElement;
const btnDemo = document.getElementById("hub-btn-demo") as HTMLButtonElement;
const btnImport = document.getElementById("hub-btn-import") as HTMLButtonElement;
const fileImportInput = document.getElementById("hub-file-import") as HTMLInputElement;
const meetingSearchInput = document.getElementById("hub-meeting-search") as HTMLInputElement;
const platformFilterSelect = document.getElementById("hub-platform-filter") as HTMLSelectElement;
const meetingListEl = document.getElementById("hub-meeting-list")!;

const titleInput = document.getElementById("hub-title-input") as HTMLInputElement;
const btnDelete = document.getElementById("hub-btn-delete") as HTMLButtonElement;
const meetingMetaEl = document.getElementById("hub-meeting-meta")!;
const uttSearchInput = document.getElementById("hub-utt-search") as HTMLInputElement;
const speakerFilterSelect = document.getElementById("hub-speaker-filter") as HTMLSelectElement;
const tagFilterSelect = document.getElementById("hub-tag-filter") as HTMLSelectElement;
const transcriptListEl = document.getElementById("hub-transcript-list")!;

const noteForm = document.getElementById("hub-note-form") as HTMLFormElement;
const noteSpeakerInput = document.getElementById("hub-note-speaker") as HTMLInputElement;
const noteTextInput = document.getElementById("hub-note-text") as HTMLInputElement;
const noteTagSelect = document.getElementById("hub-note-tag") as HTMLSelectElement;
const noteSubmitBtn = document.getElementById("hub-note-submit") as HTMLButtonElement;
const noteErrorEl = document.getElementById("hub-note-error")!;

const exportLabelEl = document.getElementById("hub-export-label")!;
const btnCopyMd = document.getElementById("exp-copy-md") as HTMLButtonElement;
const btnExpMd = document.getElementById("exp-md") as HTMLButtonElement;
const btnExpDocx = document.getElementById("exp-docx") as HTMLButtonElement;
const btnExpSrt = document.getElementById("exp-srt") as HTMLButtonElement;
const btnExpVtt = document.getElementById("exp-vtt") as HTMLButtonElement;
const btnExpHtml = document.getElementById("exp-html") as HTMLButtonElement;
const btnExpBackup = document.getElementById("exp-backup") as HTMLButtonElement;

const sumModeSelect = document.getElementById("sum-mode") as HTMLSelectElement;
const sumTemplateSelect = document.getElementById("sum-template") as HTMLSelectElement;
const btnGenerate = document.getElementById("sum-generate") as HTMLButtonElement;
const speakerStatsEl = document.getElementById("hub-speaker-stats")!;
const summaryOutputEl = document.getElementById("hub-summary-output")!;

const dlgDelete = document.getElementById("dlg-delete") as HTMLDialogElement;
const dlgDeleteTitle = document.getElementById("dlg-delete-title")!;
const dlgDeleteBody = document.getElementById("dlg-delete-body")!;
const dlgDeleteCancel = document.getElementById("dlg-delete-cancel") as HTMLButtonElement;
const dlgDeleteConfirm = document.getElementById("dlg-delete-confirm") as HTMLButtonElement;

const dlgByok = document.getElementById("dlg-byok") as HTMLDialogElement;
const dlgByokTitle = document.getElementById("dlg-byok-title")!;
const dlgByokPrivacy = document.getElementById("dlg-byok-privacy")!;
const byokForm = document.getElementById("byok-form") as HTMLFormElement;
const lblByokProvider = document.getElementById("lbl-byok-provider")!;
const byokProviderSelect = document.getElementById("byok-provider") as HTMLSelectElement;
const lblByokBaseUrl = document.getElementById("lbl-byok-baseurl")!;
const hintByokBaseUrl = document.getElementById("hint-byok-baseurl")!;
const byokBaseUrlInput = document.getElementById("byok-baseurl") as HTMLInputElement;
const errByokBaseUrl = document.getElementById("err-byok-baseurl")!;
const lblByokModel = document.getElementById("lbl-byok-model")!;
const byokModelInput = document.getElementById("byok-model") as HTMLInputElement;
const errByokModel = document.getElementById("err-byok-model")!;
const lblByokApiKey = document.getElementById("lbl-byok-apikey")!;
const byokKeyStatus = document.getElementById("byok-key-status")!;
const byokApiKeyInput = document.getElementById("byok-apikey") as HTMLInputElement;
const btnClearKey = document.getElementById("btn-clear-key") as HTMLButtonElement;
const dlgByokCancel = document.getElementById("dlg-byok-cancel") as HTMLButtonElement;
const dlgByokSave = document.getElementById("dlg-byok-save") as HTMLButtonElement;

const toastEl = document.getElementById("hub-toast")!;

function showToast(msg: string): void {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 2800);
}

function populateTemplateSelect(): void {
  clearChildren(sumTemplateSelect);
  for (const tpl of SUMMARY_TEMPLATES) {
    sumTemplateSelect.appendChild(
      el("option", {
        value: tpl.id,
        text: currentLang === "zh-CN" ? tpl.zhName : tpl.enName,
        selected: tpl.id === summaryTemplateId,
      }),
    );
  }
}

function applyLocalizedLabels(): void {
  brandTitle.textContent = t(currentLang, "brandName");
  brandSub.textContent = t(currentLang, "brandSub");
  btnByok.textContent = t(currentLang, "byokSettings");
  btnLang.textContent = t(currentLang, "langToggle");

  const themeUi = formatThemeButtonLabel(currentLang, currentTheme, false);
  btnTheme.textContent = themeUi.text;
  btnTheme.setAttribute("aria-label", themeUi.ariaLabel);

  btnNew.textContent = t(currentLang, "newManualMeeting");
  btnDemo.textContent = t(currentLang, "loadDemo");
  btnImport.textContent = t(currentLang, "importFile");
  meetingSearchInput.placeholder = t(currentLang, "searchMeetings");
  titleInput.placeholder = t(currentLang, "meetingTitlePlaceholder");
  btnDelete.textContent = t(currentLang, "deleteMeeting");
  uttSearchInput.placeholder = t(currentLang, "searchTranscript");
  noteSpeakerInput.placeholder = t(currentLang, "addNoteSpeakerPlaceholder");
  noteTextInput.placeholder = t(currentLang, "addNoteTextPlaceholder");
  noteSubmitBtn.textContent = t(currentLang, "addNoteBtn");
  noteErrorEl.textContent = t(currentLang, "noteRequiredError");

  exportLabelEl.textContent = t(currentLang, "exportBarLabel");
  btnCopyMd.textContent = t(currentLang, "copyMarkdown");
  btnExpMd.textContent = t(currentLang, "exportMd");
  btnExpDocx.textContent = t(currentLang, "exportDocx");
  btnExpSrt.textContent = t(currentLang, "exportSrt");
  btnExpVtt.textContent = t(currentLang, "exportVtt");
  btnExpHtml.textContent = t(currentLang, "exportHtml");
  btnExpBackup.textContent = t(currentLang, "exportBackup");

  const optOffline = sumModeSelect.options[0];
  const optByok = sumModeSelect.options[1];
  if (optOffline) optOffline.textContent = t(currentLang, "modeOffline");
  if (optByok) optByok.textContent = t(currentLang, "modeByok");
  btnGenerate.textContent = isGenerating
    ? t(currentLang, "generating")
    : t(currentLang, "generateSummary");

  dlgDeleteTitle.textContent = t(currentLang, "confirmDeleteTitle");
  dlgDeleteBody.textContent = t(currentLang, "confirmDeleteBody");
  dlgDeleteCancel.textContent = t(currentLang, "cancel");
  dlgDeleteConfirm.textContent = t(currentLang, "confirmDeleteBtn");

  dlgByokTitle.textContent = t(currentLang, "byokDialogTitle");
  dlgByokPrivacy.textContent = t(currentLang, "byokPrivacyNote");
  lblByokProvider.textContent = t(currentLang, "byokProvider");
  lblByokBaseUrl.textContent = t(currentLang, "byokBaseUrl");
  hintByokBaseUrl.textContent = t(currentLang, "byokBaseUrlHint");
  errByokBaseUrl.textContent = t(currentLang, "byokBaseUrlError");
  lblByokModel.textContent = t(currentLang, "byokModel");
  errByokModel.textContent = t(currentLang, "byokModelError");
  lblByokApiKey.textContent = t(currentLang, "byokApiKey");
  btnClearKey.textContent = t(currentLang, "byokClearKey");
  dlgByokCancel.textContent = t(currentLang, "cancel");
  dlgByokSave.textContent = t(currentLang, "saveSettings");

  populateTemplateSelect();
}

function renderLiveBadge(): void {
  if (!activeState || activeState.status === "idle") {
    liveBadge.className = "badge";
    liveText.textContent = t(currentLang, "statusIdle");
  } else if (activeState.status === "paused") {
    liveBadge.className = "badge badge-paused";
    liveText.textContent = t(currentLang, "statusPaused");
  } else {
    liveBadge.className = "badge badge-live";
    liveText.textContent = `${t(currentLang, "statusLive")} (${activeState.utteranceCount})`;
  }
}

function renderMeetingList(): void {
  clearChildren(meetingListEl);
  const filtered = filterMeetings(meetings, {
    query: meetingSearchQuery,
    platform: platformFilter,
  });

  if (filtered.length === 0) {
    meetingListEl.appendChild(
      el("div", { className: "empty-state", text: t(currentLang, "noMeetings") }),
    );
    return;
  }

  for (const m of filtered) {
    const dateStr = new Date(m.startedAt).toISOString().slice(0, 10);
    const dur = formatDuration(m.startedAt, m.endedAt);
    const item = el(
      "button",
      {
        type: "button",
        className: m.id === selectedMeetingId ? "meeting-item active" : "meeting-item",
        on: {
          click: () => {
            void selectMeeting(m.id);
          },
        },
      },
      el("div", { className: "meeting-item-title", text: m.title }),
      el(
        "div",
        { className: "meeting-item-meta" },
        el("span", { text: `${getPlatformLabel(m.platform, currentLang)} · ${dateStr}` }),
        el("span", { text: `${m.utteranceCount} ${t(currentLang, "utterancesUnit")} · ${dur}` }),
      ),
    );
    meetingListEl.appendChild(item);
  }
}

async function toggleUtteranceTag(u: UtteranceRecord, tag: Exclude<UtteranceTag, "none">): Promise<void> {
  if (!selectedBundle) return;
  const nextTag: UtteranceTag = u.tag === tag ? "none" : tag;
  const updated: UtteranceRecord = { ...u, tag: nextTag, pinned: nextTag === "highlight" };
  await putUtterance(updated);
  selectedBundle.utterances = selectedBundle.utterances.map((item) =>
    item.id === u.id ? updated : item,
  );
  renderSelectedMeeting();
}

function renderSelectedMeeting(): void {
  const hasBundle = Boolean(selectedBundle);
  titleInput.disabled = !hasBundle;
  btnDelete.disabled = !hasBundle;
  btnCopyMd.disabled = !hasBundle;
  btnExpMd.disabled = !hasBundle;
  btnExpDocx.disabled = !hasBundle;
  btnExpSrt.disabled = !hasBundle;
  btnExpVtt.disabled = !hasBundle;
  btnExpHtml.disabled = !hasBundle;
  btnExpBackup.disabled = !hasBundle;
  btnGenerate.disabled = !hasBundle || isGenerating;

  if (!selectedBundle) {
    titleInput.value = "";
    clearChildren(meetingMetaEl);
    clearChildren(transcriptListEl);
    clearChildren(speakerStatsEl);
    clearChildren(summaryOutputEl);
    transcriptListEl.appendChild(
      el(
        "div",
        { className: "empty-state" },
        el("h3", { text: t(currentLang, "hubWelcomeTitle") }),
        el("p", { text: t(currentLang, "hubWelcomeBody") }),
      ),
    );
    summaryOutputEl.appendChild(
      el("div", { className: "empty-state", text: t(currentLang, "noSummaryYet") }),
    );
    return;
  }

  const { meeting, utterances, summaries } = selectedBundle;
  if (document.activeElement !== titleInput) {
    titleInput.value = meeting.title;
  }

  // Metadata bar
  clearChildren(meetingMetaEl);
  const dateStr = new Date(meeting.startedAt).toISOString().slice(0, 10);
  const maxSec = utterances.reduce((m, u) => Math.max(m, u.relativeSec), 0);
  const dur = formatDuration(meeting.startedAt, meeting.endedAt, maxSec);
  const totalWords = utterances.reduce((s, u) => s + countWords(u.text), 0);
  meetingMetaEl.appendChild(el("span", { text: getPlatformLabel(meeting.platform, currentLang) }));
  meetingMetaEl.appendChild(el("span", { text: dateStr }));
  meetingMetaEl.appendChild(el("span", { text: dur }));
  meetingMetaEl.appendChild(el("span", { text: `${utterances.length} ${t(currentLang, "utterancesUnit")}` }));
  meetingMetaEl.appendChild(el("span", { text: `${totalWords} ${t(currentLang, "wordsUnit")}` }));

  // Update speaker dropdown
  const speakers = Array.from(new Set(utterances.map((u) => u.speaker)));
  const prevSpeaker = speakerFilter;
  clearChildren(speakerFilterSelect);
  speakerFilterSelect.appendChild(el("option", { value: "all", text: t(currentLang, "allSpeakers") }));
  for (const spk of speakers) {
    speakerFilterSelect.appendChild(
      el("option", { value: spk, text: spk, selected: spk === prevSpeaker }),
    );
  }
  if (prevSpeaker !== "all" && !speakers.includes(prevSpeaker)) {
    speakerFilter = "all";
  }

  // Transcript cards
  clearChildren(transcriptListEl);
  const visibleUtterances = filterUtterances(utterances, {
    query: uttSearchQuery,
    speaker: speakerFilter,
    tag: tagFilter,
  });

  if (visibleUtterances.length === 0) {
    transcriptListEl.appendChild(
      el("div", { className: "empty-state", text: t(currentLang, "noUtterancesYet") }),
    );
  } else {
    for (const u of visibleUtterances) {
      const tagSpecs: Array<{ tag: Exclude<UtteranceTag, "none">; icon: string }> = [
        { tag: "highlight", icon: "⭐" },
        { tag: "action", icon: "✅" },
        { tag: "decision", icon: "📌" },
        { tag: "question", icon: "❓" },
      ];
      const card = el(
        "article",
        { className: "utterance-card" },
        el(
          "div",
          { className: "utterance-head" },
          el(
            "div",
            { className: "utterance-meta" },
            el("span", { className: "ts-chip", text: formatRelativeTime(u.relativeSec) }),
            el("span", { className: "speaker-name", text: u.speaker }),
            u.tag !== "none"
              ? el("span", {
                  className: `tag-pill tag-${u.tag}`,
                  text: `${getTagIcon(u.tag)} ${getTagLabel(u.tag, currentLang)}`,
                })
              : null,
          ),
          el(
            "div",
            { className: "utterance-tags" },
            ...tagSpecs.map(({ tag, icon }) =>
              el("button", {
                type: "button",
                className: "tag-icon-btn",
                text: icon,
                title: getTagLabel(tag, currentLang),
                aria: { label: getTagLabel(tag, currentLang), pressed: u.tag === tag },
                on: { click: () => void toggleUtteranceTag(u, tag) },
              }),
            ),
          ),
        ),
        el("p", { className: "utterance-text", text: u.text }),
      );
      transcriptListEl.appendChild(card);
    }
  }

  // Speaker share bars
  clearChildren(speakerStatsEl);
  const stats = computeSpeakerStats(utterances);
  if (stats.length > 0) {
    speakerStatsEl.appendChild(el("div", { className: "section-label", text: t(currentLang, "speakerShare") }));
    for (const s of stats) {
      const fill = el("div", { className: "speaker-bar-fill" });
      fill.style.width = `${Math.max(4, Math.min(100, s.sharePercent))}%`;
      speakerStatsEl.appendChild(
        el(
          "div",
          { className: "speaker-bar-row" },
          el(
            "div",
            { className: "speaker-bar-meta" },
            el("span", { text: s.speaker }),
            el("span", { text: `${s.sharePercent.toFixed(1)}% · ${s.wordCount} ${t(currentLang, "wordsUnit")}` }),
          ),
          el("div", { className: "speaker-bar-track" }, fill),
        ),
      );
    }
  }

  // Latest summary output
  clearChildren(summaryOutputEl);
  const latestSummary = summaries[0];
  if (latestSummary) {
    summaryOutputEl.appendChild(renderMarkdownToFragment(latestSummary.markdown));
  } else {
    summaryOutputEl.appendChild(
      el("div", { className: "empty-state", text: t(currentLang, "noSummaryYet") }),
    );
  }
}

async function selectMeeting(meetingId: string | null, seq = ++refreshSeq): Promise<void> {
  selectedMeetingId = meetingId;
  speakerFilter = "all";
  tagFilter = "all";
  uttSearchQuery = "";
  uttSearchInput.value = "";
  tagFilterSelect.value = "all";

  const bundle = meetingId ? await getMeetingBundle(meetingId).catch(() => null) : null;
  if (seq !== refreshSeq) return;
  selectedBundle = bundle;
  renderMeetingList();
  renderSelectedMeeting();
}

async function refreshAll(preferredMeetingId?: string | null): Promise<void> {
  const seq = ++refreshSeq;
  const [stateRes, list] = await Promise.all([
    sendRuntimeMessage({ type: "MUTEJOT_GET_ACTIVE_STATE" }).catch(() => ({ ok: false, state: undefined })),
    listMeetings().catch(() => [] as MeetingRecord[]),
  ]);
  if (seq !== refreshSeq) return;
  if (stateRes.state) activeState = stateRes.state;
  meetings = list;
  renderLiveBadge();

  const targetId =
    preferredMeetingId ??
    (selectedMeetingId && meetings.some((m) => m.id === selectedMeetingId)
      ? selectedMeetingId
      : meetings[0]?.id ?? null);

  await selectMeeting(targetId, seq);
}

// ============================================================================
// Actions: Create Manual Note, Load Demo, Import, Rename, Delete, Add Line
// ============================================================================
btnNew.addEventListener("click", async () => {
  const now = Date.now();
  const meeting: MeetingRecord = {
    id: createId("mtg"),
    title: currentLang === "zh-CN" ? `手动会议笔记 ${new Date(now).toISOString().slice(0, 10)}` : `Meeting Notes ${new Date(now).toISOString().slice(0, 10)}`,
    platform: "manual",
    url: "",
    startedAt: now,
    endedAt: null,
    language: currentLang,
    participants: [],
    utteranceCount: 0,
    wordCount: 0,
    tags: [],
    status: "ended",
  };
  await putMeeting(meeting);
  showToast(t(currentLang, "savedToast"));
  await refreshAll(meeting.id);
  noteTextInput.focus();
});

btnDemo.addEventListener("click", async () => {
  const demo = createSampleMeetingBundle(currentLang);
  const summaryMd = generateOfflineSummary(demo.meeting, demo.utterances, "executive", currentLang);
  demo.summaries.push({
    id: createId("sum"),
    meetingId: demo.meeting.id,
    provider: "offline",
    templateId: "executive",
    markdown: summaryMd,
    createdAt: Date.now(),
  });
  await saveMeetingBundle(demo);
  showToast(t(currentLang, "demoLoaded"));
  await refreshAll(demo.meeting.id);
});

btnImport.addEventListener("click", () => {
  fileImportInput.value = "";
  fileImportInput.click();
});

fileImportInput.addEventListener("change", async () => {
  const file = fileImportInput.files?.[0];
  if (!file) return;
  try {
    const raw = await file.text();
    if (file.name.toLowerCase().endsWith(".json")) {
      const importedBundles = parseMeetingBackupJson(raw);
      for (const b of importedBundles) {
        await saveMeetingBundle(b);
      }
      showToast(`${t(currentLang, "importSuccess")} (${importedBundles.length})`);
      await refreshAll(importedBundles[0]?.meeting.id ?? null);
    } else {
      const cleanTitle = file.name.replace(/\.(?:srt|vtt|txt)$/i, "") || "Imported Transcript";
      const parsed = parseTranscriptText(raw, { title: cleanTitle, language: currentLang });
      await saveMeetingBundle({
        meeting: parsed.meeting,
        utterances: parsed.utterances,
        summaries: [],
      });
      showToast(t(currentLang, "importSuccess"));
      await refreshAll(parsed.meeting.id);
    }
  } catch (err) {
    showToast(`${t(currentLang, "importFailed")}${err instanceof Error ? err.message : String(err)}`);
  }
});

titleInput.addEventListener("change", async () => {
  if (!selectedBundle) return;
  const nextTitle = titleInput.value.trim().slice(0, 160);
  if (!nextTitle) {
    titleInput.value = selectedBundle.meeting.title;
    return;
  }
  selectedBundle.meeting.title = nextTitle;
  await putMeeting(selectedBundle.meeting);
  meetings = meetings.map((m) => (m.id === selectedBundle!.meeting.id ? { ...selectedBundle!.meeting } : m));
  renderMeetingList();
  showToast(t(currentLang, "savedToast"));
});

btnDelete.addEventListener("click", () => {
  if (!selectedBundle) return;
  dlgDelete.showModal();
});

dlgDeleteCancel.addEventListener("click", () => dlgDelete.close());
dlgDeleteConfirm.addEventListener("click", async () => {
  const idToDelete = selectedBundle?.meeting.id;
  dlgDelete.close();
  if (!idToDelete) return;
  await deleteMeetingCascade(idToDelete);
  selectedMeetingId = null;
  selectedBundle = null;
  await refreshAll(null);
});

noteForm.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  if (!noteForm.checkValidity()) {
    noteTextInput.reportValidity();
    noteTextInput.focus();
    return;
  }
  if (!selectedBundle) {
    btnNew.click();
    return;
  }
  const speaker = noteSpeakerInput.value.trim() || (currentLang === "zh-CN" ? "我" : "You");
  const text = noteTextInput.value.trim();
  const tag = (noteTagSelect.value as UtteranceTag) || "none";
  const now = Date.now();
  const lastSec = selectedBundle.utterances.reduce((m, u) => Math.max(m, u.relativeSec), 0);
  const utt: UtteranceRecord = {
    id: createId("utt"),
    meetingId: selectedBundle.meeting.id,
    speaker,
    text,
    timestampMs: now,
    relativeSec: selectedBundle.utterances.length === 0 ? 0 : lastSec + 10,
    tag,
    pinned: tag === "highlight",
  };
  selectedBundle.utterances.push(utt);
  selectedBundle.meeting.utteranceCount = selectedBundle.utterances.length;
  selectedBundle.meeting.wordCount = selectedBundle.utterances.reduce((s, u) => s + countWords(u.text), 0);
  selectedBundle.meeting.participants = Array.from(new Set(selectedBundle.utterances.map((u) => u.speaker)));
  await putMeetingAndUtterance(selectedBundle.meeting, utt);

  noteTextInput.value = "";
  noteTextInput.setAttribute("aria-invalid", "false");
  meetings = meetings.map((m) => (m.id === selectedBundle!.meeting.id ? { ...selectedBundle!.meeting } : m));
  renderMeetingList();
  renderSelectedMeeting();
  showToast(t(currentLang, "savedToast"));
});

// ============================================================================
// Filters
// ============================================================================
meetingSearchInput.addEventListener("input", () => {
  meetingSearchQuery = meetingSearchInput.value;
  renderMeetingList();
});

platformFilterSelect.addEventListener("change", () => {
  platformFilter = platformFilterSelect.value as MeetingPlatform | "all";
  renderMeetingList();
});

uttSearchInput.addEventListener("input", () => {
  uttSearchQuery = uttSearchInput.value;
  renderSelectedMeeting();
});

speakerFilterSelect.addEventListener("change", () => {
  speakerFilter = speakerFilterSelect.value;
  renderSelectedMeeting();
});

tagFilterSelect.addEventListener("change", () => {
  tagFilter = tagFilterSelect.value as UtteranceTag | "all";
  renderSelectedMeeting();
});

// ============================================================================
// 5 Zero-Dependency Offline Exporters (`<a download>` Blob URL — Zero `downloads` perm)
// ============================================================================
btnCopyMd.addEventListener("click", async () => {
  if (!selectedBundle) return;
  const md = exportMarkdown({
    meeting: selectedBundle.meeting,
    utterances: selectedBundle.utterances,
    summary: selectedBundle.summaries[0] ?? null,
    lang: currentLang,
  });
  const ok = await copyTextToClipboard(md);
  showToast(ok ? t(currentLang, "copiedMarkdown") : "Clipboard unavailable");
});

btnExpMd.addEventListener("click", () => {
  if (!selectedBundle) return;
  const md = exportMarkdown({
    meeting: selectedBundle.meeting,
    utterances: selectedBundle.utterances,
    summary: selectedBundle.summaries[0] ?? null,
    lang: currentLang,
  });
  const slug = slugifyFilename(selectedBundle.meeting.title);
  downloadBlobViaAnchor(new Blob([md], { type: "text/markdown;charset=utf-8" }), `${slug}.md`);
});

btnExpDocx.addEventListener("click", async () => {
  if (!selectedBundle) return;
  const bytes = await buildMeetingDocx({
    meeting: selectedBundle.meeting,
    utterances: selectedBundle.utterances,
    summary: selectedBundle.summaries[0] ?? null,
    lang: currentLang,
  });
  const slug = slugifyFilename(selectedBundle.meeting.title);
  downloadBlobViaAnchor(
    new Blob([bytes as unknown as BlobPart], {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    }),
    `${slug}.docx`,
  );
});

btnExpSrt.addEventListener("click", () => {
  if (!selectedBundle) return;
  const srt = exportSrt(selectedBundle.utterances);
  const slug = slugifyFilename(selectedBundle.meeting.title);
  downloadBlobViaAnchor(new Blob([srt], { type: "application/x-subrip;charset=utf-8" }), `${slug}.srt`);
});

btnExpVtt.addEventListener("click", () => {
  if (!selectedBundle) return;
  const vtt = exportVtt(selectedBundle.utterances, selectedBundle.meeting.title);
  const slug = slugifyFilename(selectedBundle.meeting.title);
  downloadBlobViaAnchor(new Blob([vtt], { type: "text/vtt;charset=utf-8" }), `${slug}.vtt`);
});

btnExpHtml.addEventListener("click", () => {
  if (!selectedBundle) return;
  const html = exportInteractiveHtml({
    meeting: selectedBundle.meeting,
    utterances: selectedBundle.utterances,
    summary: selectedBundle.summaries[0] ?? null,
    lang: currentLang,
  });
  const slug = slugifyFilename(selectedBundle.meeting.title);
  downloadBlobViaAnchor(new Blob([html], { type: "text/html;charset=utf-8" }), `${slug}.html`);
});

btnExpBackup.addEventListener("click", () => {
  if (!selectedBundle) return;
  const json = serializeMeetingBackup([selectedBundle]);
  const slug = slugifyFilename(selectedBundle.meeting.title);
  downloadBlobViaAnchor(
    new Blob([json], { type: "application/json;charset=utf-8" }),
    `${slug}.mutejot.json`,
  );
});

// ============================================================================
// Dual-Mode Summary Generation (Offline Instant Default + Optional BYOK Direct)
// ============================================================================
sumModeSelect.addEventListener("change", () => {
  summaryMode = sumModeSelect.value === "byok" ? "byok" : "offline";
});

sumTemplateSelect.addEventListener("change", () => {
  summaryTemplateId = (sumTemplateSelect.value as SummaryTemplateId) || "executive";
});

// IMPORTANT: For BYOK mode, requestOriginPermissionSync() is called SYNCHRONOUSLY before any await!
btnGenerate.addEventListener("click", () => {
  if (!selectedBundle || isGenerating) return;
  const bundle = selectedBundle;

  if (summaryMode === "offline") {
    const md = generateOfflineSummary(bundle.meeting, bundle.utterances, summaryTemplateId, currentLang);
    const rec: SummaryRecord = {
      id: createId("sum"),
      meetingId: bundle.meeting.id,
      provider: "offline",
      templateId: summaryTemplateId,
      markdown: md,
      createdAt: Date.now(),
    };
    bundle.summaries.unshift(rec);
    void putSummary(rec);
    renderSelectedMeeting();
    showToast(t(currentLang, "savedToast"));
    return;
  }

  // BYOK Mode: validate config & request origin permission synchronously inside click gesture
  const originPattern = extractOriginPattern(byokSettings.baseUrl);
  if (!originPattern || (byokSettings.provider !== "ollama" && !byokSettings.apiKey.trim())) {
    showToast(t(currentLang, "byokNeedsConfig"));
    openByokDialog();
    return;
  }

  const permissionPromise = requestOriginPermissionSync(originPattern);
  isGenerating = true;
  applyLocalizedLabels();
  renderSelectedMeeting();

  void (async () => {
    try {
      const granted = await permissionPromise;
      if (!granted) {
        showToast(t(currentLang, "byokPermDenied"));
        return;
      }
      const md = await generateByokSummary(
        bundle.meeting,
        bundle.utterances,
        { ...byokSettings, templateId: summaryTemplateId },
        currentLang,
      );
      const rec: SummaryRecord = {
        id: createId("sum"),
        meetingId: bundle.meeting.id,
        provider: byokSettings.provider,
        model: byokSettings.model,
        templateId: summaryTemplateId,
        markdown: md,
        createdAt: Date.now(),
      };
      bundle.summaries.unshift(rec);
      await putSummary(rec);
      showToast(t(currentLang, "savedToast"));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      isGenerating = false;
      applyLocalizedLabels();
      renderSelectedMeeting();
    }
  })();
});

// ============================================================================
// BYOK Settings Native <dialog>
// ============================================================================
function syncByokKeyStatus(): void {
  if (byokSettings.apiKey.trim()) {
    byokKeyStatus.textContent = `${t(currentLang, "byokKeySaved")}${maskApiKey(byokSettings.apiKey)}`;
  } else {
    byokKeyStatus.textContent = "";
  }
}

function openByokDialog(): void {
  byokProviderSelect.value = byokSettings.provider;
  byokBaseUrlInput.value = byokSettings.baseUrl;
  byokModelInput.value = byokSettings.model;
  byokApiKeyInput.value = "";
  syncByokKeyStatus();
  dlgByok.showModal();
}

btnByok.addEventListener("click", openByokDialog);
dlgByokCancel.addEventListener("click", () => dlgByok.close());

byokProviderSelect.addEventListener("change", () => {
  const nextProv = byokProviderSelect.value as ByokProvider;
  const preset = DEFAULT_BYOK_ENDPOINTS[nextProv];
  byokBaseUrlInput.value = preset.baseUrl;
  byokModelInput.value = preset.model;
});

btnClearKey.addEventListener("click", async () => {
  byokSettings.apiKey = "";
  byokApiKeyInput.value = "";
  await saveByokSettings(byokSettings);
  syncByokKeyStatus();
  showToast(t(currentLang, "savedToast"));
});

byokForm.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const baseUrlVal = byokBaseUrlInput.value.trim();
  const validOrigin = extractOriginPattern(baseUrlVal);
  if (!validOrigin) {
    byokBaseUrlInput.setCustomValidity(t(currentLang, "byokBaseUrlError"));
  } else {
    byokBaseUrlInput.setCustomValidity("");
  }

  if (!byokForm.checkValidity()) {
    byokForm.reportValidity();
    return;
  }

  const typedKey = byokApiKeyInput.value.trim();
  byokSettings = {
    provider: byokProviderSelect.value as ByokProvider,
    baseUrl: baseUrlVal,
    model: byokModelInput.value.trim(),
    apiKey: typedKey || byokSettings.apiKey,
    templateId: summaryTemplateId,
  };
  await saveByokSettings(byokSettings);
  dlgByok.close();
  showToast(t(currentLang, "savedToast"));
});

// Theme & Language Controls
btnTheme.addEventListener("click", () => {
  currentTheme = cycleThemePreference(currentTheme);
  applyThemeToDocument(currentTheme);
  void saveThemePreference(currentTheme);
  applyLocalizedLabels();
});

btnLang.addEventListener("click", () => {
  currentLang = currentLang === "en" ? "zh-CN" : "en";
  void saveLanguagePreference(currentLang);
  applyLocalizedLabels();
  renderLiveBadge();
  renderMeetingList();
  renderSelectedMeeting();
});

subscribeThemePreference((theme) => {
  currentTheme = theme;
  applyThemeToDocument(theme);
  applyLocalizedLabels();
});

ext?.runtime?.onMessage?.addListener?.((msg: RuntimeMessage) => {
  if (msg?.type === "MUTEJOT_BROADCAST_UPDATE") {
    void refreshAll(selectedMeetingId);
  }
});

// Bootstrap
void (async () => {
  bindAccessibleValidation(document);
  const [theme, lang, savedByok] = await Promise.all([
    loadThemePreference(),
    loadLanguagePreference(detectDefaultLanguage()),
    loadByokSettings(),
  ]);
  currentTheme = theme;
  currentLang = lang;
  byokSettings = savedByok;
  applyThemeToDocument(theme);
  applyLocalizedLabels();

  const urlParams = new URLSearchParams(window.location.search);
  const requestedId = urlParams.get("meeting");
  await refreshAll(requestedId);
  document.documentElement.dataset.mutejotReady = "1";
})();
