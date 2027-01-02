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
import {
  generateByokSummary,
  generateOfflineSummary,
  testByokConnection,
} from "../ai/summarizer.js";
import {
  computeSpeakerStats,
  countWords,
  normalizeCaptionText,
  normalizeSpeakerName,
} from "../core/caption-merger.js";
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
  safeSlice,
  slugifyFilename,
} from "../shared/dom-safe.js";
import {
  detectDefaultLanguage,
  getPlatformLabel,
  getTagIcon,
  getTagLabel,
  getTemplateLabel,
  SUMMARY_TEMPLATES,
  t,
} from "../shared/i18n.js";
import {
  applyDocumentLanguage,
  applyThemeToDocument,
  attachDialogBehavior,
  bindAccessibleValidation,
  copyTextToClipboard,
  createDefaultByokSettings,
  cycleThemePreference,
  DEFAULT_BYOK_ENDPOINTS,
  downloadBlobViaAnchor,
  ext,
  extractOriginPattern,
  focusFirstInvalidField,
  formatThemeButtonLabel,
  loadByokSettings,
  loadLanguagePreference,
  loadThemePreference,
  normalizeByokBaseUrl,
  requestOriginPermissionSync,
  resetFormValidationState,
  saveByokSettings,
  saveLanguagePreference,
  saveThemePreference,
  sendRuntimeMessage,
  subscribeLanguagePreference,
  subscribeThemePreference,
  syncFieldValidationState,
} from "../shared/platform.js";
import {
  createId,
  formatDuration,
  formatIsoDate,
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
  deleteUtteranceAndUpdateMeeting,
  filterMeetings,
  filterUtterances,
  getMeeting,
  getMeetingBundle,
  isQuotaExceededError,
  listMeetings,
  MAX_BACKUP_JSON_BYTES,
  parseMeetingBackupJson,
  putMeeting,
  putMeetingAndUtterance,
  putMeetingAndUtterances,
  putSummary,
  putUtterance,
  recomputeMeetingMetadata,
  renameSpeakerInUtterances,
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

const HUB_TRANSCRIPT_PAGE_SIZE = 200;
const HUB_CONTIGUOUS_EXPAND_MAX = 1000;
let hubVisibleLimit = HUB_TRANSCRIPT_PAGE_SIZE;
let hubRevealedTailIds = new Set<string>();
let lastRenderedMeetingId: string | null = null;
let lastRenderedFilterKey = "";
let uttSearchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let meetingSearchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let meetingSearchQuery = "";
let platformFilter: MeetingPlatform | "all" = "all";
let uttSearchQuery = "";
let speakerFilter = "all";
let tagFilter: UtteranceTag | "all" = "all";
let summaryMode: "offline" | "byok" = "offline";
let summaryTemplateId: SummaryTemplateId = "executive";
let isGenerating = false;
let activeGenerateController: AbortController | null = null;
let activeTestController: AbortController | null = null;
let isTestingConnection = false;
let isCreatingNew = false;
let isLoadingDemo = false;
let isImporting = false;
let isDeletingMeeting = false;
let isRenamingSpeaker = false;
let isSubmittingNote = false;
let isExportingDocx = false;
let utteranceMutationChain: Promise<unknown> = Promise.resolve();
let toastTimer: ReturnType<typeof setTimeout> | null = null;

function serializeUtteranceMutation<T>(fn: () => Promise<T>): Promise<T> {
  const next = utteranceMutationChain.then(fn, fn);
  utteranceMutationChain = next.catch(() => undefined);
  return next;
}
let refreshSeq = 0;
let editingUtteranceId: string | null = null;
let pendingBroadcastRefresh = false;
let renamingSpeakerOld = "";
let titleBoundMeetingId: string | null = null;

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
const brandFooterEl = document.getElementById("hub-brand-footer");
const linkHomeEl = document.getElementById("hub-link-home") as HTMLAnchorElement | null;
const linkPrivacyEl = document.getElementById("hub-link-privacy") as HTMLAnchorElement | null;

const titleInput = document.getElementById("hub-title-input") as HTMLInputElement;
const btnDelete = document.getElementById("hub-btn-delete") as HTMLButtonElement;
const meetingMetaEl = document.getElementById("hub-meeting-meta")!;
const uttSearchInput = document.getElementById("hub-utt-search") as HTMLInputElement;
const speakerFilterSelect = document.getElementById("hub-speaker-filter") as HTMLSelectElement;
const tagFilterSelect = document.getElementById("hub-tag-filter") as HTMLSelectElement;
const filterStatusBar = document.getElementById("hub-filter-status")!;
const filterCountEl = document.getElementById("hub-filter-count")!;
const btnClearFilters = document.getElementById("hub-btn-clear-filters") as HTMLButtonElement;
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
const btnCancelGenerate = document.getElementById("sum-cancel") as HTMLButtonElement;
const sumByokHint = document.getElementById("sum-byok-hint")!;
const sumByokHintText = document.getElementById("sum-byok-hint-text")!;
const btnSumByokOpen = document.getElementById("sum-byok-open-btn") as HTMLButtonElement;
const speakerStatsEl = document.getElementById("hub-speaker-stats")!;
const summaryHeaderBar = document.getElementById("hub-summary-header")!;
const summaryMetaBadge = document.getElementById("hub-summary-meta")!;
const btnCopySummary = document.getElementById("exp-copy-summary") as HTMLButtonElement;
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
const byokTestStatus = document.getElementById("byok-test-status")!;
const btnByokTest = document.getElementById("btn-byok-test") as HTMLButtonElement;
const dlgByokCancel = document.getElementById("dlg-byok-cancel") as HTMLButtonElement;
const dlgByokSave = document.getElementById("dlg-byok-save") as HTMLButtonElement;

const dlgRename = document.getElementById("dlg-rename-speaker") as HTMLDialogElement;
const dlgRenameTitle = document.getElementById("dlg-rename-title")!;
const dlgRenameBody = document.getElementById("dlg-rename-body")!;
const renameForm = document.getElementById("rename-speaker-form") as HTMLFormElement;
const lblRenameSpeaker = document.getElementById("lbl-rename-speaker")!;
const renameSpeakerInput = document.getElementById("rename-speaker-input") as HTMLInputElement;
const errRenameSpeaker = document.getElementById("err-rename-speaker")!;
const dlgRenameCancel = document.getElementById("dlg-rename-cancel") as HTMLButtonElement;
const dlgRenameSave = document.getElementById("dlg-rename-save") as HTMLButtonElement;

const toastEl = document.getElementById("hub-toast")!;

function hideToast(): void {
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  toastEl.hidden = true;
}

function showToast(msg: string): void {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
    toastTimer = null;
  }, 2800);
}

function isByokConfigured(settings: ByokSettings = byokSettings): boolean {
  const origin = extractOriginPattern(settings.baseUrl);
  if (!origin) return false;
  if (settings.provider === "ollama") return true;
  return Boolean(settings.apiKey.trim());
}

function renderByokInlineHint(): void {
  if (summaryMode !== "byok") {
    sumByokHint.hidden = true;
    return;
  }
  const configured = isByokConfigured(byokSettings);
  sumByokHint.hidden = false;
  sumByokHint.className = configured ? "byok-inline-hint" : "byok-inline-hint is-missing";
  if (configured) {
    const providerLabel = byokSettings.provider.toUpperCase();
    sumByokHintText.textContent = t(currentLang, "byokStatusConfigured")
      .replace("{provider}", providerLabel)
      .replace("{model}", byokSettings.model);
  } else {
    sumByokHintText.textContent = t(currentLang, "byokStatusMissing");
  }
  btnSumByokOpen.textContent = t(currentLang, "byokOpenSettings");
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

function localizeSelectOptions(): void {
  // 1. Platform filter dropdown
  platformFilterSelect.setAttribute("aria-label", t(currentLang, "ariaFilterSource"));
  const platformLabels: Record<string, string> = {
    all: t(currentLang, "allPlatforms"),
    "google-meet": getPlatformLabel("google-meet", currentLang),
    "microsoft-teams": getPlatformLabel("microsoft-teams", currentLang),
    "zoom-web": getPlatformLabel("zoom-web", currentLang),
    manual: getPlatformLabel("manual", currentLang),
    imported: getPlatformLabel("imported", currentLang),
  };
  for (const opt of Array.from(platformFilterSelect.options)) {
    const label = platformLabels[opt.value];
    if (label) opt.textContent = label;
  }

  // 2. Transcript tag filter dropdown
  tagFilterSelect.setAttribute("aria-label", t(currentLang, "ariaFilterTag"));
  const tagFilterLabels: Record<string, string> = {
    all: t(currentLang, "allTags"),
    highlight: `⭐ ${getTagLabel("highlight", currentLang)}`,
    action: `✅ ${getTagLabel("action", currentLang)}`,
    decision: `📌 ${getTagLabel("decision", currentLang)}`,
    question: `❓ ${getTagLabel("question", currentLang)}`,
  };
  for (const opt of Array.from(tagFilterSelect.options)) {
    const label = tagFilterLabels[opt.value];
    if (label) opt.textContent = label;
  }

  // 3. Inline note composer tag dropdown
  noteTagSelect.setAttribute("aria-label", t(currentLang, "ariaNoteTag"));
  const noteTagLabels: Record<string, string> = {
    none: t(currentLang, "noteTagNone"),
    highlight: `⭐ ${getTagLabel("highlight", currentLang)}`,
    action: `✅ ${getTagLabel("action", currentLang)}`,
    decision: `📌 ${getTagLabel("decision", currentLang)}`,
    question: `❓ ${getTagLabel("question", currentLang)}`,
  };
  for (const opt of Array.from(noteTagSelect.options)) {
    const label = noteTagLabels[opt.value];
    if (label) opt.textContent = label;
  }

  // 4. BYOK provider dropdown
  const providerLabels: Record<string, string> = {
    openai: t(currentLang, "providerOpenai"),
    anthropic: t(currentLang, "providerAnthropic"),
    gemini: t(currentLang, "providerGemini"),
    ollama: t(currentLang, "providerOllama"),
  };
  for (const opt of Array.from(byokProviderSelect.options)) {
    const label = providerLabels[opt.value];
    if (label) opt.textContent = label;
  }

  // 5. Accessible labels on remaining selects & inputs
  meetingSearchInput.setAttribute("aria-label", t(currentLang, "ariaSearchMeetings"));
  uttSearchInput.setAttribute("aria-label", t(currentLang, "ariaSearchTranscript"));
  noteSpeakerInput.setAttribute("aria-label", t(currentLang, "ariaNoteSpeaker"));
  noteTextInput.setAttribute("aria-label", t(currentLang, "ariaNoteText"));
  speakerFilterSelect.setAttribute("aria-label", t(currentLang, "ariaFilterSpeaker"));
  sumModeSelect.setAttribute("aria-label", t(currentLang, "ariaSummaryEngine"));
  sumTemplateSelect.setAttribute("aria-label", t(currentLang, "ariaSummaryTemplate"));
  titleInput.setAttribute("aria-label", t(currentLang, "ariaMeetingTitle"));
}

function applyLocalizedLabels(): void {
  applyDocumentLanguage(currentLang, t(currentLang, "pageTitleHub"));
  brandTitle.textContent = t(currentLang, "brandName");
  brandSub.textContent = t(currentLang, "brandSub");
  if (brandFooterEl) {
    brandFooterEl.setAttribute("aria-label", t(currentLang, "ariaBrandLinks"));
  }
  if (linkHomeEl) {
    linkHomeEl.href = t(currentLang, "linkHomeUrl");
    linkHomeEl.textContent = t(currentLang, "linkHomeLabel");
  }
  if (linkPrivacyEl) {
    linkPrivacyEl.href = t(currentLang, "linkPrivacyUrl");
    linkPrivacyEl.textContent = t(currentLang, "linkPrivacyLabel");
  }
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
  btnClearFilters.textContent = t(currentLang, "clearFilters");
  noteSpeakerInput.placeholder = t(currentLang, "addNoteSpeakerPlaceholder");
  noteTextInput.placeholder = t(currentLang, "addNoteTextPlaceholder");
  noteSubmitBtn.textContent = t(currentLang, "addNoteBtn");
  noteErrorEl.textContent = t(currentLang, "noteRequiredError");

  exportLabelEl.textContent = t(currentLang, "exportBarLabel");
  btnCopyMd.textContent = t(currentLang, "copyMarkdown");
  btnCopySummary.textContent = t(currentLang, "copySummary");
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
  btnCancelGenerate.textContent = t(currentLang, "cancelGenerate");
  btnCancelGenerate.hidden = !isGenerating;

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
  btnByokTest.textContent = isTestingConnection
    ? t(currentLang, "byokTesting")
    : t(currentLang, "byokTestBtn");
  dlgByokCancel.textContent = t(currentLang, "cancel");
  dlgByokSave.textContent = t(currentLang, "saveSettings");

  dlgRenameTitle.textContent = t(currentLang, "renameSpeakerTitle");
  lblRenameSpeaker.textContent = t(currentLang, "renameSpeakerLabel");
  errRenameSpeaker.textContent = t(currentLang, "renameSpeakerError");
  dlgRenameCancel.textContent = t(currentLang, "cancel");
  dlgRenameSave.textContent = t(currentLang, "renameSpeakerBtn");

  localizeSelectOptions();
  populateTemplateSelect();
  syncByokKeyStatus();
  renderByokInlineHint();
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

function cancelMeetingSearchDebounce(): void {
  if (meetingSearchDebounceTimer) {
    clearTimeout(meetingSearchDebounceTimer);
    meetingSearchDebounceTimer = null;
  }
}

function cancelUttSearchDebounce(): void {
  if (uttSearchDebounceTimer) {
    clearTimeout(uttSearchDebounceTimer);
    uttSearchDebounceTimer = null;
  }
}

function clearMeetingFilters(): void {
  cancelMeetingSearchDebounce();
  meetingSearchQuery = "";
  platformFilter = "all";
  meetingSearchInput.value = "";
  platformFilterSelect.value = "all";
  renderMeetingList();
}

function clearTranscriptFilters(): void {
  cancelUttSearchDebounce();
  uttSearchQuery = "";
  speakerFilter = "all";
  tagFilter = "all";
  hubVisibleLimit = HUB_TRANSCRIPT_PAGE_SIZE;
  hubRevealedTailIds.clear();
  uttSearchInput.value = "";
  speakerFilterSelect.value = "all";
  tagFilterSelect.value = "all";
  renderSelectedMeeting();
}

function hasActiveTranscriptFilters(): boolean {
  return Boolean(uttSearchQuery.trim() || speakerFilter !== "all" || tagFilter !== "all");
}

function flushPendingRefreshIfIdle(): void {
  if (!editingUtteranceId && pendingBroadcastRefresh) {
    pendingBroadcastRefresh = false;
    void refreshAll(selectedMeetingId, { preserveFilters: true });
  }
}

function renderMeetingList(): void {
  cancelMeetingSearchDebounce();
  clearChildren(meetingListEl);
  const filtered = filterMeetings(meetings, {
    query: meetingSearchQuery,
    platform: platformFilter,
  });

  if (filtered.length === 0) {
    const hasFilter = Boolean(meetingSearchQuery.trim() || platformFilter !== "all");
    if (meetings.length > 0 && hasFilter) {
      meetingListEl.appendChild(
        el(
          "div",
          { className: "empty-state" },
          el("p", { text: t(currentLang, "noMatchingMeetings") }),
          el(
            "div",
            { className: "empty-state-actions" },
            el("button", {
              type: "button",
              className: "btn btn-sm",
              text: t(currentLang, "clearFilters"),
              on: { click: clearMeetingFilters },
            }),
          ),
        ),
      );
    } else {
      meetingListEl.appendChild(
        el("div", { className: "empty-state", text: t(currentLang, "noMeetings") }),
      );
    }
    return;
  }

  const frag = document.createDocumentFragment();
  for (const m of filtered) {
    const dateStr = formatIsoDate(m.startedAt);
    const dur = formatDuration(m.startedAt, m.endedAt);
    const isActive = m.id === selectedMeetingId;
    const item = el(
      "button",
      {
        type: "button",
        className: isActive ? "meeting-item active" : "meeting-item",
        aria: isActive ? { current: "true" } : undefined,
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
    frag.appendChild(item);
  }
  meetingListEl.appendChild(frag);
}

async function copyUtteranceLine(u: UtteranceRecord): Promise<void> {
  const formatted = `[${formatRelativeTime(u.relativeSec)}] ${u.speaker}: ${u.text}`;
  const ok = await copyTextToClipboard(formatted);
  showToast(ok ? t(currentLang, "copiedLine") : t(currentLang, "clipboardUnavailable"));
}

async function deleteUtteranceLine(u: UtteranceRecord): Promise<void> {
  const expectedMeetingId = selectedBundle?.meeting.id;
  if (!expectedMeetingId) return;
  await serializeUtteranceMutation(async () => {
    const targetBundle = selectedBundle;
    if (!targetBundle || targetBundle.meeting.id !== expectedMeetingId) return;
    if (!targetBundle.utterances.some((item) => item.id === u.id)) return;
    const targetId = targetBundle.meeting.id;
    const nextUtterances = targetBundle.utterances.filter((item) => item.id !== u.id);
    const nextMeeting = recomputeMeetingMetadata(targetBundle.meeting, nextUtterances);
    try {
      await deleteUtteranceAndUpdateMeeting(nextMeeting, u.id);
      meetings = meetings.map((m) => (m.id === targetId ? { ...nextMeeting } : m));
      if (selectedBundle && selectedBundle.meeting.id === targetId) {
        selectedBundle.utterances = nextUtterances;
        selectedBundle.meeting = nextMeeting;
        hubRevealedTailIds.delete(u.id);
        if (editingUtteranceId === u.id) {
          editingUtteranceId = null;
        }
        renderSelectedMeeting();
        flushPendingRefreshIfIdle();
      }
      void sendRuntimeMessage({
        type: "MUTEJOT_NOTIFY_UPDATE",
        reason: "delete",
        meetingId: targetId,
        utteranceId: u.id,
      });
      renderMeetingList();
      showToast(t(currentLang, "lineDeleted"));
    } catch (err) {
      showToast(isQuotaExceededError(err) ? t(currentLang, "quotaExceededToast") : String(err));
    }
  });
}

async function saveEditedUtterance(
  u: UtteranceRecord,
  nextSpeakerRaw: string,
  nextTextRaw: string,
): Promise<boolean> {
  const expectedMeetingId = selectedBundle?.meeting.id;
  if (!expectedMeetingId) return false;
  const cleanText = normalizeCaptionText(nextTextRaw);
  if (!cleanText) {
    showToast(t(currentLang, "editLineEmptyError"));
    return false;
  }
  return serializeUtteranceMutation(async () => {
    const targetBundle = selectedBundle;
    if (!targetBundle || targetBundle.meeting.id !== expectedMeetingId) return false;
    const latestU = targetBundle.utterances.find((item) => item.id === u.id);
    if (!latestU) return false;
    const targetId = targetBundle.meeting.id;
    const cleanSpeaker = normalizeSpeakerName(nextSpeakerRaw || latestU.speaker);
    const updated: UtteranceRecord = { ...latestU, speaker: cleanSpeaker, text: cleanText };
    const nextUtterances = targetBundle.utterances.map((item) =>
      item.id === u.id ? updated : item,
    );
    const nextMeeting = recomputeMeetingMetadata(targetBundle.meeting, nextUtterances);
    try {
      await putMeetingAndUtterance(nextMeeting, updated);
      meetings = meetings.map((m) => (m.id === targetId ? { ...nextMeeting } : m));
      if (selectedBundle && selectedBundle.meeting.id === targetId) {
        selectedBundle.utterances = nextUtterances;
        selectedBundle.meeting = nextMeeting;
        editingUtteranceId = null;
        renderSelectedMeeting();
        flushPendingRefreshIfIdle();
      }
      void sendRuntimeMessage({
        type: "MUTEJOT_NOTIFY_UPDATE",
        reason: "edit",
        meetingId: targetId,
        utteranceId: u.id,
      });
      renderMeetingList();
      showToast(t(currentLang, "savedToast"));
      return true;
    } catch (err) {
      showToast(isQuotaExceededError(err) ? t(currentLang, "quotaExceededToast") : String(err));
      return false;
    }
  });
}

function openRenameSpeakerDialog(speakerName: string): void {
  if (!selectedBundle) return;
  renamingSpeakerOld = speakerName;
  resetFormValidationState(renameForm);
  dlgRenameTitle.textContent = t(currentLang, "renameSpeakerTitle");
  dlgRenameBody.textContent = t(currentLang, "renameSpeakerBody").replace("{name}", speakerName);
  lblRenameSpeaker.textContent = t(currentLang, "renameSpeakerLabel");
  errRenameSpeaker.textContent = t(currentLang, "renameSpeakerError");
  renameSpeakerInput.value = speakerName;
  dlgRename.returnValue = "";
  hideToast();
  dlgRename.showModal();
  renameSpeakerInput.select();
}

async function toggleUtteranceTag(u: UtteranceRecord, tag: Exclude<UtteranceTag, "none">): Promise<void> {
  const expectedMeetingId = selectedBundle?.meeting.id;
  if (!expectedMeetingId) return;
  await serializeUtteranceMutation(async () => {
    const targetBundle = selectedBundle;
    if (!targetBundle || targetBundle.meeting.id !== expectedMeetingId) return;
    const latestU = targetBundle.utterances.find((item) => item.id === u.id);
    if (!latestU) return;
    const targetId = targetBundle.meeting.id;
    const nextTag: UtteranceTag = latestU.tag === tag ? "none" : tag;
    const updated: UtteranceRecord = { ...latestU, tag: nextTag, pinned: nextTag === "highlight" };
    try {
      await putUtterance(updated);
      if (selectedBundle && selectedBundle.meeting.id === targetId) {
        selectedBundle.utterances = selectedBundle.utterances.map((item) =>
          item.id === u.id ? updated : item,
        );
        renderSelectedMeeting();
      }
      void sendRuntimeMessage({
        type: "MUTEJOT_NOTIFY_UPDATE",
        reason: "tag",
        meetingId: targetId,
        utteranceId: u.id,
        tag: nextTag,
      });
    } catch (err) {
      showToast(isQuotaExceededError(err) ? t(currentLang, "quotaExceededToast") : String(err));
    }
  });
}

function renderSelectedMeeting(options: { revealUtteranceId?: string } = {}): void {
  cancelUttSearchDebounce();
  const hasBundle = Boolean(selectedBundle);
  titleInput.disabled = !hasBundle;
  btnDelete.disabled = !hasBundle || isDeletingMeeting;
  uttSearchInput.disabled = !hasBundle;
  speakerFilterSelect.disabled = !hasBundle;
  tagFilterSelect.disabled = !hasBundle;
  btnCopyMd.disabled = !hasBundle;
  btnExpMd.disabled = !hasBundle;
  btnExpDocx.disabled = !hasBundle || isExportingDocx;
  btnExpSrt.disabled = !hasBundle;
  btnExpVtt.disabled = !hasBundle;
  btnExpHtml.disabled = !hasBundle;
  btnExpBackup.disabled = !hasBundle;
  sumModeSelect.disabled = !hasBundle;
  sumTemplateSelect.disabled = !hasBundle;
  btnGenerate.disabled = !hasBundle || isGenerating;
  renderByokInlineHint();

  if (!selectedBundle) {
    titleInput.value = "";
    titleBoundMeetingId = null;
    lastRenderedMeetingId = null;
    lastRenderedFilterKey = "";
    filterStatusBar.hidden = true;
    summaryHeaderBar.hidden = true;
    clearChildren(meetingMetaEl);
    clearChildren(transcriptListEl);
    clearChildren(speakerStatsEl);
    clearChildren(summaryOutputEl);
    transcriptListEl.scrollTop = 0;
    transcriptListEl.appendChild(
      el(
        "div",
        { className: "empty-state" },
        el("h3", { text: t(currentLang, "hubWelcomeTitle") }),
        el("p", { text: t(currentLang, "hubWelcomeBody") }),
        el(
          "div",
          { className: "empty-state-actions" },
          el("button", {
            type: "button",
            className: "btn btn-primary",
            text: t(currentLang, "loadDemoFull"),
            on: { click: () => btnDemo.click() },
          }),
          el("button", {
            type: "button",
            className: "btn",
            text: t(currentLang, "importTranscriptFull"),
            on: { click: () => btnImport.click() },
          }),
          el("button", {
            type: "button",
            className: "btn",
            text: t(currentLang, "newManualMeeting"),
            on: { click: () => btnNew.click() },
          }),
        ),
      ),
    );
    summaryOutputEl.appendChild(
      el("div", { className: "empty-state", text: t(currentLang, "noSummaryYet") }),
    );
    return;
  }

  const { meeting, utterances, summaries } = selectedBundle;
  if (document.activeElement !== titleInput || titleBoundMeetingId !== meeting.id) {
    titleInput.value = meeting.title;
    titleBoundMeetingId = meeting.id;
  }

  // Metadata bar
  clearChildren(meetingMetaEl);
  const dateStr = formatIsoDate(meeting.startedAt);
  const maxSec = utterances.reduce(
    (m, u) => (Number.isFinite(u.relativeSec) ? Math.max(m, u.relativeSec) : m),
    0,
  );
  const dur = formatDuration(meeting.startedAt, meeting.endedAt, maxSec);
  const totalWords = utterances.reduce((s, u) => s + countWords(u.text), 0);
  meetingMetaEl.appendChild(el("span", { text: getPlatformLabel(meeting.platform, currentLang) }));
  meetingMetaEl.appendChild(el("span", { text: dateStr }));
  meetingMetaEl.appendChild(el("span", { text: dur }));
  meetingMetaEl.appendChild(el("span", { text: `${utterances.length} ${t(currentLang, "utterancesUnit")}` }));
  meetingMetaEl.appendChild(el("span", { text: `${totalWords} ${t(currentLang, "wordsUnit")}` }));

  // Update speaker dropdown (deduplicated case-insensitively)
  const speakerMap = new Map<string, string>();
  for (const u of utterances) {
    const key = u.speaker.toLowerCase();
    if (!speakerMap.has(key)) speakerMap.set(key, u.speaker);
  }
  const speakers = Array.from(speakerMap.values());
  const prevSpeaker = speakerFilter;
  const prevSpeakerLower = prevSpeaker.toLowerCase();
  clearChildren(speakerFilterSelect);
  speakerFilterSelect.appendChild(el("option", { value: "all", text: t(currentLang, "allSpeakers") }));
  let matchedSpeakerValue: string | null = null;
  for (const spk of speakers) {
    const isMatch = prevSpeaker !== "all" && spk.toLowerCase() === prevSpeakerLower;
    if (isMatch) matchedSpeakerValue = spk;
    speakerFilterSelect.appendChild(
      el("option", { value: spk, text: spk, selected: isMatch }),
    );
  }
  if (prevSpeaker !== "all") {
    speakerFilter = matchedSpeakerValue ?? "all";
  }

  // Transcript cards + Filter feedback
  const filterKey = `${uttSearchQuery}\0${speakerFilter}\0${tagFilter}`;
  const preserveScroll = lastRenderedMeetingId === meeting.id && lastRenderedFilterKey === filterKey;
  const prevScrollTop = preserveScroll ? transcriptListEl.scrollTop : 0;
  lastRenderedMeetingId = meeting.id;
  lastRenderedFilterKey = filterKey;
  clearChildren(transcriptListEl);
  const visibleUtterances = filterUtterances(utterances, {
    query: uttSearchQuery,
    speaker: speakerFilter,
    tag: tagFilter,
  });

  const filtersOn = hasActiveTranscriptFilters();
  filterStatusBar.hidden = !(filtersOn && utterances.length > 0);
  if (filtersOn && utterances.length > 0) {
    filterCountEl.textContent = t(currentLang, "showingFilteredLines")
      .replace("{shown}", String(visibleUtterances.length))
      .replace("{total}", String(utterances.length));
  }

  let revealedCardEl: HTMLElement | null = null;
  if (visibleUtterances.length === 0) {
    if (utterances.length > 0 && filtersOn) {
      transcriptListEl.appendChild(
        el(
          "div",
          { className: "empty-state" },
          el("p", { text: t(currentLang, "noMatchingCaptions") }),
          el(
            "div",
            { className: "empty-state-actions" },
            el("button", {
              type: "button",
              className: "btn btn-sm",
              text: t(currentLang, "clearFilters"),
              on: { click: clearTranscriptFilters },
            }),
          ),
        ),
      );
    } else {
      transcriptListEl.appendChild(
        el("div", { className: "empty-state", text: t(currentLang, "noUtterancesYet") }),
      );
    }
  } else {
    if (options.revealUtteranceId) {
      const revealIdx = visibleUtterances.findIndex((item) => item.id === options.revealUtteranceId);
      if (revealIdx >= hubVisibleLimit) {
        if (revealIdx < HUB_CONTIGUOUS_EXPAND_MAX) {
          hubVisibleLimit = revealIdx + 1;
        } else {
          hubRevealedTailIds.add(options.revealUtteranceId);
        }
      }
    }
    if (editingUtteranceId) {
      const editIdx = visibleUtterances.findIndex((item) => item.id === editingUtteranceId);
      if (editIdx >= hubVisibleLimit) {
        if (editIdx < HUB_CONTIGUOUS_EXPAND_MAX) {
          hubVisibleLimit = editIdx + 20;
        } else {
          hubRevealedTailIds.add(editingUtteranceId);
        }
      }
    }
    const renderedSlice =
      visibleUtterances.length > hubVisibleLimit
        ? visibleUtterances.slice(0, hubVisibleLimit)
        : visibleUtterances;
    const revealedTail: UtteranceRecord[] = [];
    if (visibleUtterances.length > hubVisibleLimit && hubRevealedTailIds.size > 0) {
      for (let idx = hubVisibleLimit; idx < visibleUtterances.length; idx++) {
        const candidate = visibleUtterances[idx]!;
        if (hubRevealedTailIds.has(candidate.id)) {
          revealedTail.push(candidate);
        }
      }
    }

    const buildUtteranceCard = (u: UtteranceRecord): HTMLElement => {
      const tagSpecs: Array<{ tag: Exclude<UtteranceTag, "none">; icon: string }> = [
        { tag: "highlight", icon: "⭐" },
        { tag: "action", icon: "✅" },
        { tag: "decision", icon: "📌" },
        { tag: "question", icon: "❓" },
      ];
      const isEditing = editingUtteranceId === u.id;

      let bodyNode: HTMLElement;
      if (isEditing) {
        const spkEditInput = el("input", {
          type: "text",
          className: "input",
          value: u.speaker,
          maxLength: 80,
          aria: { label: t(currentLang, "ariaNoteSpeaker") },
        });
        const textEditArea = el("textarea", {
          className: "textarea",
          rows: 2,
          value: u.text,
          maxLength: 4000,
          aria: { label: t(currentLang, "ariaNoteText") },
        });
        const onEditKeydown = (ev: KeyboardEvent) => {
          if (ev.isComposing) return;
          if (ev.key === "Escape") {
            ev.preventDefault();
            editingUtteranceId = null;
            renderSelectedMeeting();
            flushPendingRefreshIfIdle();
          } else if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
            ev.preventDefault();
            void saveEditedUtterance(u, spkEditInput.value, textEditArea.value);
          }
        };
        spkEditInput.addEventListener("keydown", onEditKeydown);
        textEditArea.addEventListener("keydown", onEditKeydown);

        bodyNode = el(
          "div",
          { className: "utt-edit-box" },
          spkEditInput,
          textEditArea,
          el(
            "div",
            { className: "utt-edit-actions" },
            el("button", {
              type: "button",
              className: "btn btn-sm",
              text: t(currentLang, "cancel"),
              on: {
                click: () => {
                  editingUtteranceId = null;
                  renderSelectedMeeting();
                  flushPendingRefreshIfIdle();
                },
              },
            }),
            el("button", {
              type: "button",
              className: "btn btn-primary btn-sm",
              text: t(currentLang, "saveEdit"),
              on: {
                click: () => {
                  void saveEditedUtterance(u, spkEditInput.value, textEditArea.value);
                },
              },
            }),
          ),
        );
        queueMicrotask(() => textEditArea.focus());
      } else {
        bodyNode = el("p", { className: "utterance-text", text: u.text });
      }

      const card = el(
        "article",
        { className: "utterance-card", dataset: { uttId: u.id } },
        el(
          "div",
          { className: "utterance-head" },
          el(
            "div",
            { className: "utterance-meta" },
            el("span", { className: "ts-chip", text: formatRelativeTime(u.relativeSec) }),
            el("button", {
              type: "button",
              className: "speaker-name-btn",
              text: u.speaker,
              title: `${t(currentLang, "renameSpeakerAction")}: ${u.speaker}`,
              aria: { label: `${t(currentLang, "renameSpeakerAction")}: ${u.speaker}` },
              on: { click: () => openRenameSpeakerDialog(u.speaker) },
            }),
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
            el("span", { className: "utterance-action-sep", aria: { hidden: true } }),
            el("button", {
              type: "button",
              className: "tag-icon-btn",
              text: "📋",
              title: t(currentLang, "copyLine"),
              dataset: { action: "copy" },
              aria: { label: t(currentLang, "copyLine") },
              on: { click: () => void copyUtteranceLine(u) },
            }),
            el("button", {
              type: "button",
              className: "tag-icon-btn",
              text: "✎",
              title: t(currentLang, "editLine"),
              dataset: { action: "edit" },
              aria: { label: t(currentLang, "editLine"), pressed: isEditing },
              on: {
                click: () => {
                  editingUtteranceId = isEditing ? null : u.id;
                  renderSelectedMeeting();
                  if (!editingUtteranceId) flushPendingRefreshIfIdle();
                },
              },
            }),
            el("button", {
              type: "button",
              className: "tag-icon-btn is-danger",
              text: "🗑",
              title: t(currentLang, "deleteLine"),
              dataset: { action: "delete" },
              aria: { label: t(currentLang, "deleteLine") },
              on: { click: () => void deleteUtteranceLine(u) },
            }),
          ),
        ),
        bodyNode,
      );
      if (options.revealUtteranceId && u.id === options.revealUtteranceId) {
        revealedCardEl = card;
      }
      return card;
    };

    const frag = document.createDocumentFragment();
    for (const u of renderedSlice) {
      frag.appendChild(buildUtteranceCard(u));
    }
    const remaining = visibleUtterances.length - renderedSlice.length - revealedTail.length;
    if (remaining > 0) {
      frag.appendChild(
        el(
          "div",
          { className: "load-more-row" },
          el("button", {
            type: "button",
            className: "btn btn-sm load-more-btn",
            dataset: { action: "load-more" },
            text: t(currentLang, "loadMoreCaptions").replace("{count}", String(remaining)),
            on: {
              click: () => {
                hubVisibleLimit += HUB_TRANSCRIPT_PAGE_SIZE;
                renderSelectedMeeting();
              },
            },
          }),
        ),
      );
    }
    for (const u of revealedTail) {
      frag.appendChild(buildUtteranceCard(u));
    }
    transcriptListEl.appendChild(frag);
  }

  if (revealedCardEl) {
    if (typeof (revealedCardEl as HTMLElement).scrollIntoView === "function") {
      (revealedCardEl as HTMLElement).scrollIntoView({ block: "nearest" });
    } else {
      transcriptListEl.scrollTop = transcriptListEl.scrollHeight;
    }
  } else {
    transcriptListEl.scrollTop = prevScrollTop;
  }

  // Speaker share bars (with quick batch rename button per speaker)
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
            el(
              "span",
              { className: "speaker-bar-meta-left" },
              el("span", { text: s.speaker }),
              el("button", {
                type: "button",
                className: "speaker-rename-chip",
                text: "✎",
                title: `${t(currentLang, "renameSpeakerAction")}: ${s.speaker}`,
                aria: { label: `${t(currentLang, "renameSpeakerAction")}: ${s.speaker}` },
                on: { click: () => openRenameSpeakerDialog(s.speaker) },
              }),
            ),
            el("span", { text: `${s.sharePercent.toFixed(1)}% · ${s.wordCount} ${t(currentLang, "wordsUnit")}` }),
          ),
          el("div", { className: "speaker-bar-track" }, fill),
        ),
      );
    }
  }

  // Latest summary output + Copy Summary header
  clearChildren(summaryOutputEl);
  const latestSummary = summaries[0];
  if (latestSummary) {
    summaryHeaderBar.hidden = false;
    const engineLabel =
      latestSummary.provider === "offline"
        ? t(currentLang, "modeOffline")
        : `${latestSummary.provider.toUpperCase()}${latestSummary.model ? ` · ${latestSummary.model}` : ""}`;
    summaryMetaBadge.textContent = `${engineLabel} · ${getTemplateLabel(latestSummary.templateId, currentLang)}`;
    btnCopySummary.disabled = false;
    summaryOutputEl.appendChild(renderMarkdownToFragment(latestSummary.markdown));
  } else {
    summaryHeaderBar.hidden = true;
    btnCopySummary.disabled = true;
    summaryOutputEl.appendChild(
      el("div", { className: "empty-state", text: t(currentLang, "noSummaryYet") }),
    );
  }
}

async function selectMeeting(
  meetingId: string | null,
  options: { preserveFilters?: boolean; seq?: number } = {},
): Promise<void> {
  const seq = options.seq ?? ++refreshSeq;
  const switchingMeeting = meetingId !== selectedMeetingId;
  if (
    switchingMeeting &&
    document.activeElement === titleInput &&
    selectedBundle &&
    titleBoundMeetingId === selectedBundle.meeting.id &&
    meetings.some((m) => m.id === selectedBundle!.meeting.id)
  ) {
    titleInput.blur();
  }
  selectedMeetingId = meetingId;

  if (switchingMeeting || !options.preserveFilters) {
    cancelUttSearchDebounce();
    editingUtteranceId = null;
    speakerFilter = "all";
    tagFilter = "all";
    uttSearchQuery = "";
    hubVisibleLimit = HUB_TRANSCRIPT_PAGE_SIZE;
    hubRevealedTailIds.clear();
    uttSearchInput.value = "";
    tagFilterSelect.value = "all";
  }

  const bundle = meetingId ? await getMeetingBundle(meetingId).catch(() => null) : null;
  if (seq !== refreshSeq) return;
  selectedBundle = bundle;
  try {
    const url = new URL(window.location.href);
    if (meetingId && bundle) {
      url.searchParams.set("meeting", meetingId);
    } else {
      url.searchParams.delete("meeting");
    }
    window.history.replaceState(null, "", url.toString());
  } catch {
    // ignore history restriction in synthetic test contexts
  }
  renderMeetingList();
  renderSelectedMeeting();
}

async function refreshAll(
  preferredMeetingId?: string | null,
  options: { preserveFilters?: boolean } = {},
): Promise<void> {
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

  await selectMeeting(targetId, {
    preserveFilters: Boolean(options.preserveFilters && targetId === selectedMeetingId),
    seq,
  });
}

// ============================================================================
// Actions: Create Manual Note, Load Demo, Import, Rename, Delete, Add Line
// ============================================================================
btnNew.addEventListener("click", async () => {
  if (isCreatingNew) return;
  isCreatingNew = true;
  btnNew.disabled = true;
  const now = Date.now();
  const meeting: MeetingRecord = {
    id: createId("mtg"),
    title: currentLang === "zh-CN" ? `手动会议笔记 ${formatIsoDate(now)}` : `Meeting Notes ${formatIsoDate(now)}`,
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
  try {
    await putMeeting(meeting);
    selectedMeetingId = meeting.id;
    showToast(t(currentLang, "savedToast"));
    await refreshAll(meeting.id);
    void sendRuntimeMessage({ type: "MUTEJOT_NOTIFY_UPDATE", reason: "state", meetingId: meeting.id });
    noteTextInput.focus();
  } catch (err) {
    showToast(isQuotaExceededError(err) ? t(currentLang, "quotaExceededToast") : String(err));
  } finally {
    isCreatingNew = false;
    btnNew.disabled = false;
  }
});

btnDemo.addEventListener("click", async () => {
  if (isLoadingDemo) return;
  isLoadingDemo = true;
  btnDemo.disabled = true;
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
  try {
    await saveMeetingBundle(demo);
    selectedMeetingId = demo.meeting.id;
    showToast(t(currentLang, "demoLoaded"));
    await refreshAll(demo.meeting.id);
    void sendRuntimeMessage({ type: "MUTEJOT_NOTIFY_UPDATE", reason: "state", meetingId: demo.meeting.id });
  } catch (err) {
    showToast(isQuotaExceededError(err) ? t(currentLang, "quotaExceededToast") : String(err));
  } finally {
    isLoadingDemo = false;
    btnDemo.disabled = false;
  }
});

btnImport.addEventListener("click", () => {
  if (isImporting) return;
  fileImportInput.value = "";
  fileImportInput.click();
});

fileImportInput.addEventListener("change", async () => {
  const file = fileImportInput.files?.[0];
  if (!file || isImporting) return;
  isImporting = true;
  btnImport.disabled = true;
  try {
    if (file.size > MAX_BACKUP_JSON_BYTES) {
      showToast(t(currentLang, "importTooLargeError"));
      return;
    }
    const raw = await file.text();
    if (file.name.toLowerCase().endsWith(".json")) {
      const importedBundles = parseMeetingBackupJson(raw);
      if (importedBundles.length === 0) {
        showToast(t(currentLang, "importEmptyError"));
        return;
      }
      for (const b of importedBundles) {
        await saveMeetingBundle(b);
      }
      const firstId = importedBundles[0]?.meeting.id ?? null;
      if (firstId) selectedMeetingId = firstId;
      showToast(`${t(currentLang, "importSuccess")} (${importedBundles.length})`);
      await refreshAll(firstId);
      void sendRuntimeMessage({
        type: "MUTEJOT_NOTIFY_UPDATE",
        reason: "state",
        meetingId: firstId ?? undefined,
      });
    } else {
      const cleanTitle = file.name.replace(/\.(?:srt|vtt|txt)$/i, "") || "Imported Transcript";
      const parsed = parseTranscriptText(raw, { title: cleanTitle, language: currentLang });
      if (parsed.utterances.length === 0) {
        showToast(t(currentLang, "importEmptyError"));
        return;
      }
      await saveMeetingBundle({
        meeting: parsed.meeting,
        utterances: parsed.utterances,
        summaries: [],
      });
      selectedMeetingId = parsed.meeting.id;
      showToast(t(currentLang, "importSuccess"));
      await refreshAll(parsed.meeting.id);
      void sendRuntimeMessage({
        type: "MUTEJOT_NOTIFY_UPDATE",
        reason: "state",
        meetingId: parsed.meeting.id,
      });
    }
  } catch (err) {
    showToast(
      isQuotaExceededError(err)
        ? t(currentLang, "quotaExceededToast")
        : `${t(currentLang, "importFailed")}${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    isImporting = false;
    btnImport.disabled = false;
    fileImportInput.value = "";
  }
});

titleInput.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && !ev.isComposing) {
    ev.preventDefault();
    titleInput.blur();
  }
});

titleInput.addEventListener("change", async () => {
  const targetBundle = selectedBundle;
  if (!targetBundle || titleBoundMeetingId !== targetBundle.meeting.id) return;
  const targetId = targetBundle.meeting.id;
  const nextTitle = safeSlice(titleInput.value.trim(), 160);
  if (!nextTitle) {
    titleInput.value = targetBundle.meeting.title;
    return;
  }
  if (nextTitle === targetBundle.meeting.title) {
    titleInput.value = nextTitle;
    return;
  }
  const nextMeeting: MeetingRecord = { ...targetBundle.meeting, title: nextTitle };
  try {
    await putMeeting(nextMeeting);
    meetings = meetings.map((m) => (m.id === targetId ? { ...nextMeeting } : m));
    if (selectedBundle && selectedBundle.meeting.id === targetId) {
      selectedBundle.meeting = nextMeeting;
    }
    void sendRuntimeMessage({
      type: "MUTEJOT_NOTIFY_UPDATE",
      reason: "state",
      meetingId: targetId,
    });
    renderMeetingList();
    showToast(t(currentLang, "savedToast"));
  } catch (err) {
    if (selectedBundle && selectedBundle.meeting.id === targetId) {
      titleInput.value = selectedBundle.meeting.title;
    }
    showToast(isQuotaExceededError(err) ? t(currentLang, "quotaExceededToast") : String(err));
  }
});

btnDelete.addEventListener("click", () => {
  if (!selectedBundle || isDeletingMeeting) return;
  dlgDelete.returnValue = "";
  hideToast();
  dlgDelete.showModal();
});

dlgDeleteCancel.addEventListener("click", () => dlgDelete.close("cancel"));
dlgDeleteConfirm.addEventListener("click", () => dlgDelete.close("confirm"));

attachDialogBehavior(dlgDelete, {
  lightDismiss: true,
  onClose: (choice) => {
    if (choice !== "confirm" || isDeletingMeeting) return;
    const idToDelete = selectedBundle?.meeting.id;
    if (!idToDelete) return;
    isDeletingMeeting = true;
    btnDelete.disabled = true;
    void (async () => {
      try {
        await deleteMeetingCascade(idToDelete);
        await sendRuntimeMessage({ type: "MUTEJOT_MEETING_DELETED", meetingId: idToDelete });
        if (selectedMeetingId === idToDelete) {
          selectedMeetingId = null;
          selectedBundle = null;
          await refreshAll(null);
        } else {
          await refreshAll(selectedMeetingId, { preserveFilters: true });
        }
      } catch (err) {
        showToast(isQuotaExceededError(err) ? t(currentLang, "quotaExceededToast") : String(err));
      } finally {
        isDeletingMeeting = false;
        btnDelete.disabled = !selectedBundle;
      }
    })();
  },
});

dlgRenameCancel.addEventListener("click", () => dlgRename.close("cancel"));
renameSpeakerInput.addEventListener("input", () => {
  renameSpeakerInput.setCustomValidity("");
});

attachDialogBehavior(dlgRename, {
  lightDismiss: true,
  onClose: () => {
    resetFormValidationState(renameForm);
  },
});

renameForm.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  if (isRenamingSpeaker) return;
  const nextSpeaker = renameSpeakerInput.value.trim();
  if (!nextSpeaker) {
    renameSpeakerInput.setCustomValidity(t(currentLang, "renameSpeakerError"));
  } else {
    renameSpeakerInput.setCustomValidity("");
  }
  if (!renameForm.checkValidity()) {
    focusFirstInvalidField(renameForm);
    return;
  }
  const targetBundle = selectedBundle;
  const oldSpeaker = renamingSpeakerOld;
  if (!targetBundle || !oldSpeaker) {
    dlgRename.close("cancel");
    return;
  }
  const targetId = targetBundle.meeting.id;
  const { utterances: updatedList, changed } = renameSpeakerInUtterances(
    targetBundle.utterances,
    oldSpeaker,
    nextSpeaker,
  );
  if (changed.length === 0) {
    dlgRename.close("cancel");
    return;
  }
  const nextMeeting = recomputeMeetingMetadata(targetBundle.meeting, updatedList);
  isRenamingSpeaker = true;
  dlgRenameSave.disabled = true;
  try {
    await putMeetingAndUtterances(nextMeeting, changed);
    const oldLower = normalizeSpeakerName(oldSpeaker).toLowerCase();
    const cleanNext = normalizeSpeakerName(nextSpeaker);
    const nextLower = cleanNext.toLowerCase();
    meetings = meetings.map((m) => (m.id === targetId ? { ...nextMeeting } : m));
    if (selectedBundle && selectedBundle.meeting.id === targetId) {
      selectedBundle.utterances = updatedList;
      selectedBundle.meeting = nextMeeting;
      if (
        speakerFilter !== "all" &&
        (speakerFilter.toLowerCase() === oldLower || speakerFilter.toLowerCase() === nextLower)
      ) {
        speakerFilter = cleanNext;
      }
      renderSelectedMeeting();
    }
    void sendRuntimeMessage({
      type: "MUTEJOT_NOTIFY_UPDATE",
      reason: "edit",
      meetingId: targetId,
    });
    dlgRename.close("save");
    renderMeetingList();
    showToast(t(currentLang, "renameSpeakerSuccess").replace("{count}", String(changed.length)));
  } catch (err) {
    showToast(isQuotaExceededError(err) ? t(currentLang, "quotaExceededToast") : String(err));
  } finally {
    isRenamingSpeaker = false;
    dlgRenameSave.disabled = false;
  }
});

noteTextInput.addEventListener("input", () => {
  noteTextInput.setCustomValidity("");
});

noteForm.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  if (isSubmittingNote) return;
  const text = noteTextInput.value.trim();
  if (!text) {
    noteTextInput.setCustomValidity(t(currentLang, "noteRequiredError"));
  } else {
    noteTextInput.setCustomValidity("");
  }
  if (!noteForm.checkValidity()) {
    focusFirstInvalidField(noteForm);
    return;
  }

  const speaker = normalizeSpeakerName(
    noteSpeakerInput.value.trim() || (currentLang === "zh-CN" ? "我" : "You"),
  );
  const tag = (noteTagSelect.value as UtteranceTag) || "none";
  const now = Date.now();
  const targetBundle = selectedBundle;

  isSubmittingNote = true;
  noteSubmitBtn.disabled = true;

  try {
    // If vault has 0 meetings yet, seamlessly create a manual meeting AND save the user's typed note!
    if (!targetBundle) {
      const meetingId = createId("mtg");
      const utt: UtteranceRecord = {
        id: createId("utt"),
        meetingId,
        speaker,
        text,
        timestampMs: now,
        relativeSec: 0,
        tag,
        pinned: tag === "highlight",
      };
      const meeting: MeetingRecord = recomputeMeetingMetadata(
        {
          id: meetingId,
          title:
            currentLang === "zh-CN"
              ? `手动会议笔记 ${formatIsoDate(now)}`
              : `Meeting Notes ${formatIsoDate(now)}`,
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
        },
        [utt],
      );
      await putMeetingAndUtterance(meeting, utt);
      selectedMeetingId = meeting.id;
      const keepSpeaker = noteSpeakerInput.value;
      const keepTag = noteTagSelect.value;
      noteForm.reset();
      noteSpeakerInput.value = keepSpeaker;
      noteTagSelect.value = keepTag;
      resetFormValidationState(noteForm);
      showToast(t(currentLang, "savedToast"));
      await refreshAll(meeting.id);
      void sendRuntimeMessage({
        type: "MUTEJOT_NOTIFY_UPDATE",
        reason: "caption",
        meetingId: meeting.id,
      });
      return;
    }

    const targetId = targetBundle.meeting.id;
    const lastSec = targetBundle.utterances.reduce((m, u) => Math.max(m, u.relativeSec), 0);
    const utt: UtteranceRecord = {
      id: createId("utt"),
      meetingId: targetId,
      speaker,
      text,
      timestampMs: now,
      relativeSec: targetBundle.utterances.length === 0 ? 0 : lastSec + 10,
      tag,
      pinned: tag === "highlight",
    };
    const nextUtterances = [...targetBundle.utterances, utt];
    const nextMeeting = recomputeMeetingMetadata(targetBundle.meeting, nextUtterances);
    await putMeetingAndUtterance(nextMeeting, utt);
    meetings = meetings.map((m) => (m.id === targetId ? { ...nextMeeting } : m));
    const keepSpeaker = noteSpeakerInput.value;
    const keepTag = noteTagSelect.value;
    noteForm.reset();
    noteSpeakerInput.value = keepSpeaker;
    noteTagSelect.value = keepTag;
    resetFormValidationState(noteForm);
    if (selectedBundle && selectedBundle.meeting.id === targetId) {
      selectedBundle.utterances = nextUtterances;
      selectedBundle.meeting = nextMeeting;
      renderSelectedMeeting({ revealUtteranceId: utt.id });
    }
    renderMeetingList();
    showToast(t(currentLang, "savedToast"));
    void sendRuntimeMessage({
      type: "MUTEJOT_NOTIFY_UPDATE",
      reason: "caption",
      meetingId: targetId,
    });
  } catch (err) {
    showToast(isQuotaExceededError(err) ? t(currentLang, "quotaExceededToast") : String(err));
  } finally {
    isSubmittingNote = false;
    noteSubmitBtn.disabled = false;
  }
});

// ============================================================================
// Filters
// ============================================================================
meetingSearchInput.addEventListener("input", () => {
  meetingSearchQuery = meetingSearchInput.value;
  cancelMeetingSearchDebounce();
  if (meetings.length > 200) {
    meetingSearchDebounceTimer = setTimeout(() => {
      meetingSearchDebounceTimer = null;
      renderMeetingList();
    }, 60);
  } else {
    renderMeetingList();
  }
});

meetingSearchInput.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && !ev.isComposing && meetingSearchDebounceTimer) {
    meetingSearchQuery = meetingSearchInput.value;
    renderMeetingList();
  }
});

platformFilterSelect.addEventListener("change", () => {
  cancelMeetingSearchDebounce();
  platformFilter = platformFilterSelect.value as MeetingPlatform | "all";
  renderMeetingList();
});

uttSearchInput.addEventListener("input", () => {
  uttSearchQuery = uttSearchInput.value;
  hubVisibleLimit = HUB_TRANSCRIPT_PAGE_SIZE;
  hubRevealedTailIds.clear();
  cancelUttSearchDebounce();
  const totalCount = selectedBundle?.utterances.length ?? 0;
  if (totalCount > 500) {
    uttSearchDebounceTimer = setTimeout(() => {
      uttSearchDebounceTimer = null;
      renderSelectedMeeting();
    }, 60);
  } else {
    renderSelectedMeeting();
  }
});

uttSearchInput.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && !ev.isComposing && uttSearchDebounceTimer) {
    uttSearchQuery = uttSearchInput.value;
    renderSelectedMeeting();
  }
});

speakerFilterSelect.addEventListener("change", () => {
  cancelUttSearchDebounce();
  speakerFilter = speakerFilterSelect.value;
  hubVisibleLimit = HUB_TRANSCRIPT_PAGE_SIZE;
  hubRevealedTailIds.clear();
  renderSelectedMeeting();
});

tagFilterSelect.addEventListener("change", () => {
  cancelUttSearchDebounce();
  tagFilter = tagFilterSelect.value as UtteranceTag | "all";
  hubVisibleLimit = HUB_TRANSCRIPT_PAGE_SIZE;
  hubRevealedTailIds.clear();
  renderSelectedMeeting();
});

btnClearFilters.addEventListener("click", clearTranscriptFilters);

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
  showToast(ok ? t(currentLang, "copiedMarkdown") : t(currentLang, "clipboardUnavailable"));
});

btnCopySummary.addEventListener("click", async () => {
  const latest = selectedBundle?.summaries[0];
  if (!latest?.markdown) return;
  const ok = await copyTextToClipboard(latest.markdown);
  showToast(ok ? t(currentLang, "copiedSummary") : t(currentLang, "clipboardUnavailable"));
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
  const targetBundle = selectedBundle;
  if (!targetBundle || isExportingDocx) return;
  isExportingDocx = true;
  btnExpDocx.disabled = true;
  try {
    const bytes = await buildMeetingDocx({
      meeting: targetBundle.meeting,
      utterances: targetBundle.utterances,
      summary: targetBundle.summaries[0] ?? null,
      lang: currentLang,
    });
    const slug = slugifyFilename(targetBundle.meeting.title);
    downloadBlobViaAnchor(
      new Blob([bytes as unknown as BlobPart], {
        type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      }),
      `${slug}.docx`,
    );
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
  } finally {
    isExportingDocx = false;
    btnExpDocx.disabled = !selectedBundle;
  }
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
  renderByokInlineHint();
});

btnSumByokOpen.addEventListener("click", () => {
  openByokDialog(
    isByokConfigured(byokSettings)
      ? undefined
      : { msg: t(currentLang, "byokNeedsConfig"), state: "neutral" },
  );
});

sumTemplateSelect.addEventListener("change", () => {
  summaryTemplateId = (sumTemplateSelect.value as SummaryTemplateId) || "executive";
});

btnCancelGenerate.addEventListener("click", () => {
  if (activeGenerateController) {
    activeGenerateController.abort();
  }
});

// IMPORTANT: For BYOK mode, requestOriginPermissionSync() is called SYNCHRONOUSLY before any await!
btnGenerate.addEventListener("click", () => {
  if (!selectedBundle || isGenerating) return;
  const bundle = selectedBundle;

  if (summaryMode === "offline") {
    const md = generateOfflineSummary(bundle.meeting, bundle.utterances, summaryTemplateId, currentLang);
    const latest = bundle.summaries[0];
    if (
      latest &&
      latest.provider === "offline" &&
      latest.templateId === summaryTemplateId &&
      latest.markdown === md
    ) {
      renderSelectedMeeting();
      showToast(t(currentLang, "savedToast"));
      return;
    }
    const rec: SummaryRecord = {
      id: createId("sum"),
      meetingId: bundle.meeting.id,
      provider: "offline",
      templateId: summaryTemplateId,
      markdown: md,
      createdAt: Date.now(),
    };
    bundle.summaries.unshift(rec);
    void putSummary(rec).then(
      () => {
        void sendRuntimeMessage({ type: "MUTEJOT_NOTIFY_UPDATE", reason: "summary", meetingId: bundle.meeting.id });
      },
      (err) => {
        if (isQuotaExceededError(err)) showToast(t(currentLang, "quotaExceededToast"));
      },
    );
    renderSelectedMeeting();
    showToast(t(currentLang, "savedToast"));
    return;
  }

  // BYOK Mode: validate config & request origin permission synchronously inside click gesture
  const reqSettings: ByokSettings = { ...byokSettings, templateId: summaryTemplateId };
  const reqLang = currentLang;
  const originPattern = extractOriginPattern(reqSettings.baseUrl);
  if (!originPattern || (reqSettings.provider !== "ollama" && !reqSettings.apiKey.trim())) {
    openByokDialog({ msg: t(currentLang, "byokNeedsConfig"), state: "err" });
    return;
  }

  const permissionPromise = requestOriginPermissionSync(originPattern);
  const controller = new AbortController();
  activeGenerateController = controller;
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
        reqSettings,
        reqLang,
        fetch,
        { signal: controller.signal },
      );
      // Guard against writing an orphan summary if the meeting was deleted mid-request
      const stillExists = await getMeeting(bundle.meeting.id).catch(() => null);
      if (!stillExists) {
        return;
      }
      const rec: SummaryRecord = {
        id: createId("sum"),
        meetingId: bundle.meeting.id,
        provider: reqSettings.provider,
        model: reqSettings.model,
        templateId: reqSettings.templateId,
        markdown: md,
        createdAt: Date.now(),
      };
      await putSummary(rec);
      bundle.summaries.unshift(rec);
      // Keep UI in sync if user switched away and back to the same meeting while generating
      if (
        selectedBundle &&
        selectedBundle !== bundle &&
        selectedBundle.meeting.id === bundle.meeting.id &&
        !selectedBundle.summaries.some((s) => s.id === rec.id)
      ) {
        selectedBundle.summaries.unshift(rec);
      }
      void sendRuntimeMessage({ type: "MUTEJOT_NOTIFY_UPDATE", reason: "summary", meetingId: bundle.meeting.id });
      showToast(t(currentLang, "savedToast"));
    } catch (err) {
      if (controller.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
        showToast(t(currentLang, "generationCancelled"));
      } else if (isQuotaExceededError(err)) {
        showToast(t(currentLang, "quotaExceededToast"));
      } else {
        showToast(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (activeGenerateController === controller) {
        activeGenerateController = null;
        isGenerating = false;
        applyLocalizedLabels();
        renderSelectedMeeting();
      }
    }
  })();
});

// ============================================================================
// BYOK Settings Native <dialog>
// ============================================================================
function canReuseSavedByokKey(provider: ByokProvider, baseUrl: string): boolean {
  if (provider === "ollama" || !byokSettings.apiKey.trim()) return false;
  if (provider !== byokSettings.provider) return false;
  const savedOrigin = extractOriginPattern(byokSettings.baseUrl);
  const nextOrigin = extractOriginPattern(baseUrl);
  if (!savedOrigin || !nextOrigin || savedOrigin !== nextOrigin) return false;
  try {
    return new URL(byokSettings.baseUrl.trim()).origin === new URL(baseUrl.trim()).origin;
  } catch {
    return false;
  }
}

function syncByokKeyStatus(): void {
  const dialogOpen = dlgByok.open;
  const checkProvider = dialogOpen ? (byokProviderSelect.value as ByokProvider) : byokSettings.provider;
  const checkUrl = dialogOpen ? normalizeByokBaseUrl(byokBaseUrlInput.value) : byokSettings.baseUrl;
  if (canReuseSavedByokKey(checkProvider, checkUrl)) {
    byokKeyStatus.textContent = `${t(currentLang, "byokKeySaved")}${maskApiKey(byokSettings.apiKey)}`;
  } else {
    byokKeyStatus.textContent = "";
  }
}

function setByokTestFeedback(msg: string, state: "neutral" | "ok" | "err" = "neutral"): void {
  if (!msg) {
    byokTestStatus.hidden = true;
    byokTestStatus.textContent = "";
    byokTestStatus.className = "byok-test-status";
    return;
  }
  byokTestStatus.hidden = false;
  byokTestStatus.textContent = msg;
  byokTestStatus.className =
    state === "ok"
      ? "byok-test-status is-ok"
      : state === "err"
        ? "byok-test-status is-err"
        : "byok-test-status";
}

function validateByokBaseUrlField(): { baseUrlVal: string; originPattern: string | null } {
  const normalized = normalizeByokBaseUrl(byokBaseUrlInput.value);
  if (normalized && normalized !== byokBaseUrlInput.value) {
    byokBaseUrlInput.value = normalized;
  }
  const originPattern = extractOriginPattern(normalized);
  if (!originPattern) {
    byokBaseUrlInput.setCustomValidity(t(currentLang, "byokBaseUrlError"));
  } else {
    byokBaseUrlInput.setCustomValidity("");
  }
  return { baseUrlVal: normalized, originPattern };
}

function validateByokModelField(): string {
  const trimmed = byokModelInput.value.trim();
  if (trimmed.length < 2) {
    byokModelInput.setCustomValidity(t(currentLang, "byokModelError"));
  } else {
    byokModelInput.setCustomValidity("");
  }
  return trimmed;
}

function openByokDialog(initialFeedback?: { msg: string; state: "neutral" | "ok" | "err" }): void {
  resetFormValidationState(byokForm);
  byokProviderSelect.value = byokSettings.provider;
  const preset = DEFAULT_BYOK_ENDPOINTS[byokSettings.provider];
  byokBaseUrlInput.placeholder = preset.baseUrl;
  byokBaseUrlInput.value = byokSettings.baseUrl;
  byokModelInput.placeholder = preset.model;
  byokModelInput.value = byokSettings.model;
  byokApiKeyInput.value = "";
  syncByokKeyStatus();
  if (initialFeedback) {
    setByokTestFeedback(initialFeedback.msg, initialFeedback.state);
  } else {
    setByokTestFeedback("");
  }
  dlgByok.returnValue = "";
  hideToast();
  dlgByok.showModal();
}

btnByok.addEventListener("click", () => openByokDialog());
dlgByokCancel.addEventListener("click", () => dlgByok.close("cancel"));

attachDialogBehavior(dlgByok, {
  lightDismiss: false,
  onClose: () => {
    if (activeTestController) {
      activeTestController.abort();
      activeTestController = null;
    }
    isTestingConnection = false;
    btnByokTest.disabled = false;
    btnByokTest.textContent = t(currentLang, "byokTestBtn");
    resetFormValidationState(byokForm);
    renderByokInlineHint();
  },
});

byokBaseUrlInput.addEventListener("input", () => {
  byokBaseUrlInput.setCustomValidity("");
  syncByokKeyStatus();
});

byokBaseUrlInput.addEventListener("blur", () => {
  if (byokBaseUrlInput.value.trim()) {
    validateByokBaseUrlField();
    syncFieldValidationState(byokBaseUrlInput);
  }
  syncByokKeyStatus();
});

byokModelInput.addEventListener("input", () => {
  byokModelInput.setCustomValidity("");
});

byokModelInput.addEventListener("blur", () => {
  if (byokModelInput.value) {
    validateByokModelField();
    syncFieldValidationState(byokModelInput);
  }
});

byokProviderSelect.addEventListener("change", () => {
  const nextProv = byokProviderSelect.value as ByokProvider;
  const preset = DEFAULT_BYOK_ENDPOINTS[nextProv];
  byokBaseUrlInput.placeholder = preset.baseUrl;
  byokBaseUrlInput.value = preset.baseUrl;
  byokBaseUrlInput.setCustomValidity("");
  byokModelInput.placeholder = preset.model;
  byokModelInput.value = preset.model;
  syncByokKeyStatus();
  setByokTestFeedback("");
});

btnClearKey.addEventListener("click", async () => {
  const prevKey = byokSettings.apiKey;
  byokSettings.apiKey = "";
  byokApiKeyInput.value = "";
  try {
    await saveByokSettings(byokSettings);
    syncByokKeyStatus();
    renderByokInlineHint();
    // Show feedback INSIDE the modal top-layer instead of an inert toast hidden behind ::backdrop
    setByokTestFeedback(t(currentLang, "byokKeyCleared"), "ok");
  } catch (err) {
    byokSettings.apiKey = prevKey;
    setByokTestFeedback(
      isQuotaExceededError(err) ? t(currentLang, "quotaExceededToast") : String(err),
      "err",
    );
  }
});

// IMPORTANT: Test Connection MUST call requestOriginPermissionSync() SYNCHRONOUSLY on click tick 1!
btnByokTest.addEventListener("click", () => {
  if (isTestingConnection) return;

  const { baseUrlVal, originPattern } = validateByokBaseUrlField();
  const modelVal = validateByokModelField();
  if (!byokForm.checkValidity()) {
    focusFirstInvalidField(byokForm);
    return;
  }

  const candidateProvider = byokProviderSelect.value as ByokProvider;
  const candidateKey =
    byokApiKeyInput.value.trim() ||
    (canReuseSavedByokKey(candidateProvider, baseUrlVal) ? byokSettings.apiKey.trim() : "");
  if (candidateProvider !== "ollama" && !candidateKey) {
    setByokTestFeedback(t(currentLang, "byokNeedsConfig"), "err");
    byokApiKeyInput.focus();
    return;
  }

  // Synchronous user-gesture permission request — ZERO await before this call!
  const permissionPromise = requestOriginPermissionSync(originPattern!);
  const candidateSettings: ByokSettings = {
    provider: candidateProvider,
    baseUrl: baseUrlVal,
    model: modelVal,
    apiKey: candidateKey,
    templateId: summaryTemplateId,
  };

  const controller = new AbortController();
  activeTestController = controller;
  isTestingConnection = true;
  btnByokTest.disabled = true;
  btnByokTest.textContent = t(currentLang, "byokTesting");
  setByokTestFeedback(t(currentLang, "byokTesting"), "neutral");

  void (async () => {
    try {
      const granted = await permissionPromise;
      if (!granted) {
        setByokTestFeedback(t(currentLang, "byokPermDenied"), "err");
        return;
      }
      await testByokConnection(candidateSettings, fetch, { signal: controller.signal });
      setByokTestFeedback(t(currentLang, "byokTestOk"), "ok");
    } catch (err) {
      if (!controller.signal.aborted) {
        setByokTestFeedback(
          `${t(currentLang, "byokTestFail")}${err instanceof Error ? err.message : String(err)}`,
          "err",
        );
      }
    } finally {
      if (activeTestController === controller) {
        activeTestController = null;
        isTestingConnection = false;
        btnByokTest.disabled = false;
        btnByokTest.textContent = t(currentLang, "byokTestBtn");
      }
    }
  })();
});

byokForm.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const { baseUrlVal } = validateByokBaseUrlField();
  const modelVal = validateByokModelField();

  if (!byokForm.checkValidity()) {
    focusFirstInvalidField(byokForm);
    return;
  }

  const typedKey = byokApiKeyInput.value.trim();
  const nextProvider = byokProviderSelect.value as ByokProvider;
  const nextApiKey =
    nextProvider === "ollama"
      ? ""
      : typedKey || (canReuseSavedByokKey(nextProvider, baseUrlVal) ? byokSettings.apiKey : "");
  const nextSettings: ByokSettings = {
    provider: nextProvider,
    baseUrl: baseUrlVal,
    model: modelVal,
    apiKey: nextApiKey,
    templateId: summaryTemplateId,
  };
  try {
    await saveByokSettings(nextSettings);
    byokSettings = nextSettings;
    dlgByok.close("save");
    renderByokInlineHint();
    showToast(t(currentLang, "savedToast"));
  } catch (err) {
    setByokTestFeedback(
      isQuotaExceededError(err) ? t(currentLang, "quotaExceededToast") : String(err),
      "err",
    );
  }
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

subscribeLanguagePreference((lang) => {
  currentLang = lang;
  applyLocalizedLabels();
  renderLiveBadge();
  renderMeetingList();
  renderSelectedMeeting();
});

ext?.runtime?.onMessage?.addListener?.((msg: RuntimeMessage) => {
  if (msg?.type === "MUTEJOT_BROADCAST_UPDATE") {
    // Do NOT interrupt an active inline caption edit — defer transcript refresh until edit finishes!
    if (editingUtteranceId) {
      pendingBroadcastRefresh = true;
      return;
    }
    void refreshAll(selectedMeetingId, { preserveFilters: true });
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
