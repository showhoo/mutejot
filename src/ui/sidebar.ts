/**
 * Live Transcript Sidebar Controller (`src/ui/sidebar.ts`).
 *
 * Works in both Firefox `sidebar_action` and Chromium `side_panel`.
 * Displays real-time meeting captions, 1-click tagging (⭐/✅/📌/❓), keyword filtering,
 * quick manual note entry (`:user-invalid` validated), and 1-click Offline Instant Summary.
 */
import { generateOfflineSummary } from "../ai/summarizer.js";
import { clearChildren, el, renderMarkdownToFragment } from "../shared/dom-safe.js";
import { detectDefaultLanguage, getTagIcon, getTagLabel, t } from "../shared/i18n.js";
import {
  applyDocumentLanguage,
  applyThemeToDocument,
  bindAccessibleValidation,
  copyTextToClipboard,
  cycleThemePreference,
  ext,
  focusFirstInvalidField,
  formatThemeButtonLabel,
  loadLanguagePreference,
  loadThemePreference,
  openHubTab,
  requiresWindowIdForSidebar,
  resetFormValidationState,
  saveLanguagePreference,
  saveThemePreference,
  sendRuntimeMessage,
  subscribeLanguagePreference,
  subscribeThemePreference,
} from "../shared/platform.js";
import {
  formatRelativeTime,
  type ActiveSessionState,
  type MeetingRecord,
  type RuntimeMessage,
  type ThemePreference,
  type UiLanguage,
  type UtteranceRecord,
  type UtteranceTag,
} from "../shared/types.js";
import {
  filterUtterances,
  getMeeting,
  isQuotaExceededError,
  listMeetings,
  listUtterancesByMeeting,
  putUtterance,
} from "../storage/meeting-db.js";

let currentLang: UiLanguage = detectDefaultLanguage();
let currentTheme: ThemePreference = "auto";
let activeState: ActiveSessionState = {
  tabId: null,
  meetingId: null,
  platform: null,
  title: "",
  status: "idle",
  captionsDetected: false,
  utteranceCount: 0,
  speakerCount: 0,
  startedAt: null,
  hudVisible: true,
};
const SIDEBAR_TRANSCRIPT_WINDOW = 150;
let sidebarVisibleWindow = SIDEBAR_TRANSCRIPT_WINDOW;
let sidebarSearchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let currentMeeting: MeetingRecord | null = null;
let utterances: UtteranceRecord[] = [];
let selectedTagFilter: UtteranceTag | "all" = "all";
let searchQuery = "";
let latestSummaryMd = "";
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let refreshSeq = 0;
let isTogglingCapture = false;
let isSubmittingNote = false;

const titleEl = document.getElementById("sb-title")!;
const subtitleEl = document.getElementById("sb-subtitle")!;
const btnHub = document.getElementById("sb-btn-hub") as HTMLButtonElement;
const btnLang = document.getElementById("sb-btn-lang") as HTMLButtonElement;
const btnTheme = document.getElementById("sb-btn-theme") as HTMLButtonElement;
const statusBadge = document.getElementById("sb-status")!;
const statusText = document.getElementById("sb-status-text")!;
const btnPause = document.getElementById("sb-btn-pause") as HTMLButtonElement;
const btnSummary = document.getElementById("sb-btn-summary") as HTMLButtonElement;
const ccNudge = document.getElementById("sb-cc-nudge")!;
const searchInput = document.getElementById("sb-search") as HTMLInputElement;
const tagFiltersEl = document.getElementById("sb-tag-filters")!;
const filterStatusBar = document.getElementById("sb-filter-status")!;
const filterCountEl = document.getElementById("sb-filter-count")!;
const btnClearFilters = document.getElementById("sb-btn-clear-filters") as HTMLButtonElement;
const summaryDrawer = document.getElementById("sb-summary-drawer")!;
const summaryHeading = document.getElementById("sb-summary-heading")!;
const summaryBody = document.getElementById("sb-summary-body")!;
const btnCopyMd = document.getElementById("sb-btn-copy-md") as HTMLButtonElement;
const btnCloseSummary = document.getElementById("sb-btn-close-summary") as HTMLButtonElement;
const transcriptEl = document.getElementById("sb-transcript")!;
const noteForm = document.getElementById("sb-note-form") as HTMLFormElement;
const noteInput = document.getElementById("sb-note-text") as HTMLInputElement;
const noteTagSelect = document.getElementById("sb-note-tag") as HTMLSelectElement;
const noteSubmit = document.getElementById("sb-note-submit") as HTMLButtonElement;
const noteError = document.getElementById("sb-note-error")!;
const brandFooterEl = document.getElementById("sb-brand-footer");
const linkHomeEl = document.getElementById("sb-link-home") as HTMLAnchorElement | null;
const linkPrivacyEl = document.getElementById("sb-link-privacy") as HTMLAnchorElement | null;
const toastEl = document.getElementById("sb-toast")!;

function showToast(msg: string): void {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 2200);
}

function cancelSidebarSearchDebounce(): void {
  if (sidebarSearchDebounceTimer) {
    clearTimeout(sidebarSearchDebounceTimer);
    sidebarSearchDebounceTimer = null;
  }
}

function renderTagFilters(): void {
  clearChildren(tagFiltersEl);
  const filters: Array<UtteranceTag | "all"> = ["all", "highlight", "action", "decision", "question"];
  for (const f of filters) {
    const label =
      f === "all" ? t(currentLang, "allTags") : `${getTagIcon(f)} ${getTagLabel(f, currentLang)}`;
    const btn = el("button", {
      type: "button",
      className: "btn btn-sm",
      text: label,
      aria: { pressed: selectedTagFilter === f },
      on: {
        click: () => {
          cancelSidebarSearchDebounce();
          selectedTagFilter = f;
          sidebarVisibleWindow = SIDEBAR_TRANSCRIPT_WINDOW;
          render();
        },
      },
    });
    tagFiltersEl.appendChild(btn);
  }
}

async function toggleUtteranceTag(u: UtteranceRecord, tag: Exclude<UtteranceTag, "none">): Promise<void> {
  const nextTag: UtteranceTag = u.tag === tag ? "none" : tag;
  const updated: UtteranceRecord = { ...u, tag: nextTag, pinned: nextTag === "highlight" };
  try {
    await putUtterance(updated);
    if (currentMeeting?.id === u.meetingId) {
      utterances = utterances.map((item) => (item.id === u.id ? updated : item));
      renderTranscript();
    }
    void sendRuntimeMessage({
      type: "MUTEJOT_NOTIFY_UPDATE",
      reason: "tag",
      meetingId: u.meetingId,
      utteranceId: u.id,
      tag: nextTag,
    });
  } catch (err) {
    showToast(isQuotaExceededError(err) ? t(currentLang, "quotaExceededToast") : String(err));
  }
}

function hasActiveFilters(): boolean {
  return Boolean(searchQuery.trim() || selectedTagFilter !== "all");
}

function clearAllFilters(): void {
  cancelSidebarSearchDebounce();
  searchQuery = "";
  selectedTagFilter = "all";
  sidebarVisibleWindow = SIDEBAR_TRANSCRIPT_WINDOW;
  searchInput.value = "";
  render();
}

function renderOpenSummaryIfVisible(): void {
  if (summaryDrawer.hidden || !currentMeeting) return;
  latestSummaryMd = generateOfflineSummary(currentMeeting, utterances, "executive", currentLang);
  clearChildren(summaryBody);
  summaryBody.appendChild(renderMarkdownToFragment(latestSummaryMd));
}

function renderTranscript(
  options: boolean | { autoScrollIfAtBottom?: boolean; forceScrollToBottom?: boolean; preserveBottomAnchor?: boolean } = false,
): void {
  cancelSidebarSearchDebounce();
  const opts =
    typeof options === "boolean"
      ? { autoScrollIfAtBottom: options }
      : options;
  const prevScrollTop = transcriptEl.scrollTop;
  const prevScrollHeight = transcriptEl.scrollHeight;
  const wasNearBottom =
    prevScrollHeight - prevScrollTop - transcriptEl.clientHeight < 48;

  clearChildren(transcriptEl);
  const visible = filterUtterances(utterances, {
    query: searchQuery,
    tag: selectedTagFilter,
  });

  const filtersOn = hasActiveFilters();
  filterStatusBar.hidden = !(filtersOn && utterances.length > 0);
  if (filtersOn && utterances.length > 0) {
    filterCountEl.textContent = t(currentLang, "showingFilteredLines")
      .replace("{shown}", String(visible.length))
      .replace("{total}", String(utterances.length));
  }

  if (visible.length === 0) {
    if (utterances.length > 0 && filtersOn) {
      transcriptEl.appendChild(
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
              on: { click: clearAllFilters },
            }),
          ),
        ),
      );
    } else {
      transcriptEl.appendChild(
        el("div", { className: "empty-state", text: t(currentLang, "noUtterancesYet") }),
      );
    }
    return;
  }

  const omittedEarlier = Math.max(0, visible.length - sidebarVisibleWindow);
  const renderedSlice = omittedEarlier > 0 ? visible.slice(omittedEarlier) : visible;
  const frag = document.createDocumentFragment();
  if (omittedEarlier > 0) {
    frag.appendChild(
      el(
        "div",
        { className: "load-more-row" },
        el("button", {
          type: "button",
          className: "btn btn-sm load-more-btn",
          dataset: { action: "load-earlier" },
          text: t(currentLang, "loadEarlierCaptions").replace("{count}", String(omittedEarlier)),
          on: {
            click: () => {
              sidebarVisibleWindow += SIDEBAR_TRANSCRIPT_WINDOW;
              renderTranscript({ preserveBottomAnchor: true });
            },
          },
        }),
      ),
    );
  }

  for (const u of renderedSlice) {
    const tagButtons: Array<{ tag: Exclude<UtteranceTag, "none">; icon: string }> = [
      { tag: "highlight", icon: "⭐" },
      { tag: "action", icon: "✅" },
      { tag: "decision", icon: "📌" },
      { tag: "question", icon: "❓" },
    ];

    const tagBar = el(
      "div",
      { className: "utterance-tags" },
      ...tagButtons.map(({ tag, icon }) =>
        el("button", {
          type: "button",
          className: "tag-icon-btn",
          text: icon,
          title: getTagLabel(tag, currentLang),
          aria: { label: getTagLabel(tag, currentLang), pressed: u.tag === tag },
          on: { click: () => void toggleUtteranceTag(u, tag) },
        }),
      ),
    );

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
        tagBar,
      ),
      el("p", { className: "utterance-text", text: u.text }),
    );
    frag.appendChild(card);
  }
  transcriptEl.appendChild(frag);

  if (opts.forceScrollToBottom || (opts.autoScrollIfAtBottom && wasNearBottom)) {
    transcriptEl.scrollTop = transcriptEl.scrollHeight;
  } else if (opts.preserveBottomAnchor) {
    const heightDelta = transcriptEl.scrollHeight - prevScrollHeight;
    transcriptEl.scrollTop = Math.max(0, prevScrollTop + heightDelta);
  } else {
    transcriptEl.scrollTop = prevScrollTop;
  }
}

function localizeNoteTagSelect(): void {
  noteTagSelect.setAttribute("aria-label", t(currentLang, "ariaNoteTag"));
  const labelByValue: Record<string, string> = {
    none: t(currentLang, "noteTagNone"),
    highlight: `⭐ ${getTagLabel("highlight", currentLang)}`,
    action: `✅ ${getTagLabel("action", currentLang)}`,
    decision: `📌 ${getTagLabel("decision", currentLang)}`,
    question: `❓ ${getTagLabel("question", currentLang)}`,
  };
  for (const opt of Array.from(noteTagSelect.options)) {
    const localized = labelByValue[opt.value];
    if (localized) opt.textContent = localized;
  }
}

function render(
  transcriptOpts: boolean | { autoScrollIfAtBottom?: boolean; forceScrollToBottom?: boolean } = false,
): void {
  applyDocumentLanguage(
    currentLang,
    t(currentLang, requiresWindowIdForSidebar() ? "pageTitleSidePanel" : "pageTitleSidebar"),
  );
  titleEl.textContent = t(currentLang, "brandName");
  subtitleEl.textContent = currentMeeting?.title || t(currentLang, "brandSub");
  btnHub.textContent = t(currentLang, "openHubCompact");
  btnLang.textContent = t(currentLang, "langToggle");
  searchInput.placeholder = t(currentLang, "searchTranscript");
  searchInput.setAttribute("aria-label", t(currentLang, "ariaSearchTranscript"));
  btnClearFilters.textContent = t(currentLang, "clearFilters");
  noteInput.placeholder = t(currentLang, "addNoteTextPlaceholder");
  noteInput.setAttribute("aria-label", t(currentLang, "ariaNoteText"));
  noteSubmit.textContent = t(currentLang, "addNoteBtn");
  noteError.textContent = t(currentLang, "noteRequiredError");
  btnSummary.textContent = t(currentLang, "summaryTitle");
  btnCopyMd.textContent = t(currentLang, "copyMarkdown");
  btnCloseSummary.setAttribute("aria-label", t(currentLang, "ariaCloseSummary"));
  summaryHeading.textContent = t(currentLang, "modeOffline");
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
  localizeNoteTagSelect();

  const themeUi = formatThemeButtonLabel(currentLang, currentTheme, true);
  btnTheme.textContent = themeUi.text;
  btnTheme.setAttribute("aria-label", themeUi.ariaLabel);

  statusBadge.className =
    activeState.status === "live"
      ? "badge badge-live"
      : activeState.status === "paused"
        ? "badge badge-paused"
        : "badge";
  statusText.textContent =
    activeState.status === "live"
      ? t(currentLang, "statusLive")
      : activeState.status === "paused"
        ? t(currentLang, "statusPaused")
        : t(currentLang, "statusIdle");

  btnPause.disabled = activeState.status === "idle" || isTogglingCapture;
  btnPause.setAttribute("aria-pressed", String(activeState.status === "paused"));
  btnPause.textContent =
    activeState.status === "paused" ? `▶ ${t(currentLang, "resume")}` : `⏸ ${t(currentLang, "pause")}`;

  const showNudge =
    activeState.status === "live" &&
    Boolean(activeState.platform) &&
    !activeState.captionsDetected &&
    utterances.length === 0;
  ccNudge.hidden = !showNudge;
  if (showNudge) ccNudge.textContent = t(currentLang, "captionsOffHint");

  renderTagFilters();
  renderTranscript(transcriptOpts);
  renderOpenSummaryIfVisible();
}

async function refresh(
  options: boolean | { autoScrollIfAtBottom?: boolean; forceScrollToBottom?: boolean } = false,
): Promise<void> {
  const seq = ++refreshSeq;
  const prevMeetingId = currentMeeting?.id ?? null;
  const stateRes = await sendRuntimeMessage({ type: "MUTEJOT_GET_ACTIVE_STATE" });
  if (seq !== refreshSeq) return;
  if (stateRes.state) activeState = stateRes.state;

  let resolvedMeeting: MeetingRecord | null = null;
  if (activeState.meetingId) {
    resolvedMeeting = await getMeeting(activeState.meetingId).catch(() => null);
    if (seq !== refreshSeq) return;
  }
  if (!resolvedMeeting) {
    const all = await listMeetings().catch(() => [] as MeetingRecord[]);
    if (seq !== refreshSeq) return;
    resolvedMeeting = all[0] ?? null;
  }

  const nextMeetingId = resolvedMeeting?.id ?? null;
  const switchedMeeting = nextMeetingId !== prevMeetingId;

  if (resolvedMeeting) {
    const nextUtterances = await listUtterancesByMeeting(resolvedMeeting.id).catch(() => []);
    if (seq !== refreshSeq) return;
    currentMeeting = resolvedMeeting;
    utterances = nextUtterances;
  } else {
    currentMeeting = null;
    utterances = [];
    summaryDrawer.hidden = true;
  }

  if (switchedMeeting) {
    cancelSidebarSearchDebounce();
    sidebarVisibleWindow = SIDEBAR_TRANSCRIPT_WINDOW;
  }

  const renderOpts =
    typeof options === "boolean"
      ? { autoScrollIfAtBottom: options, forceScrollToBottom: switchedMeeting }
      : { ...options, forceScrollToBottom: options.forceScrollToBottom || switchedMeeting };
  render(renderOpts);
}

// Event Listeners
btnTheme.addEventListener("click", () => {
  currentTheme = cycleThemePreference(currentTheme);
  applyThemeToDocument(currentTheme);
  void saveThemePreference(currentTheme);
  render();
});

btnLang.addEventListener("click", () => {
  currentLang = currentLang === "en" ? "zh-CN" : "en";
  void saveLanguagePreference(currentLang);
  render();
});

btnHub.addEventListener("click", () => {
  void openHubTab(currentMeeting?.id);
});

btnPause.addEventListener("click", async () => {
  if (isTogglingCapture) return;
  isTogglingCapture = true;
  btnPause.disabled = true;
  try {
    const action = activeState.status === "paused" ? "resume" : "pause";
    const res = await sendRuntimeMessage({ type: "MUTEJOT_TOGGLE_CAPTURE", action });
    if (res.state) activeState = res.state;
  } finally {
    isTogglingCapture = false;
    render();
  }
});

btnSummary.addEventListener("click", () => {
  if (!currentMeeting) {
    showToast(t(currentLang, "noUtterancesYet"));
    return;
  }
  latestSummaryMd = generateOfflineSummary(currentMeeting, utterances, "executive", currentLang);
  clearChildren(summaryBody);
  summaryBody.appendChild(renderMarkdownToFragment(latestSummaryMd));
  summaryDrawer.hidden = false;
});

btnCopyMd.addEventListener("click", async () => {
  if (!latestSummaryMd) return;
  const ok = await copyTextToClipboard(latestSummaryMd);
  showToast(ok ? t(currentLang, "copiedMarkdown") : t(currentLang, "clipboardUnavailable"));
});

btnCloseSummary.addEventListener("click", () => {
  summaryDrawer.hidden = true;
});

btnClearFilters.addEventListener("click", clearAllFilters);

searchInput.addEventListener("input", () => {
  searchQuery = searchInput.value;
  sidebarVisibleWindow = SIDEBAR_TRANSCRIPT_WINDOW;
  cancelSidebarSearchDebounce();
  if (utterances.length > 500) {
    sidebarSearchDebounceTimer = setTimeout(() => {
      sidebarSearchDebounceTimer = null;
      renderTranscript();
    }, 60);
  } else {
    renderTranscript();
  }
});

searchInput.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && !ev.isComposing && sidebarSearchDebounceTimer) {
    searchQuery = searchInput.value;
    renderTranscript();
  }
});

noteInput.addEventListener("input", () => {
  noteInput.setCustomValidity("");
});

noteForm.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  if (isSubmittingNote) return;
  const text = noteInput.value.trim();
  if (!text) {
    noteInput.setCustomValidity(t(currentLang, "noteRequiredError"));
  } else {
    noteInput.setCustomValidity("");
  }
  if (!noteForm.checkValidity()) {
    focusFirstInvalidField(noteForm);
    return;
  }
  isSubmittingNote = true;
  noteSubmit.disabled = true;
  try {
    const tag = (noteTagSelect.value as UtteranceTag) || "none";
    const res = await sendRuntimeMessage({
      type: "MUTEJOT_ADD_MANUAL_UTTERANCE",
      meetingId: currentMeeting?.id,
      speaker: currentLang === "zh-CN" ? "我" : "You",
      text,
      tag,
      lang: currentLang,
    });
    if (res.ok) {
      noteForm.reset();
      resetFormValidationState(noteForm);
      showToast(t(currentLang, "savedToast"));
      await refresh({ forceScrollToBottom: true });
    } else if (res.error) {
      showToast(res.error);
    }
  } finally {
    isSubmittingNote = false;
    noteSubmit.disabled = false;
  }
});

ext?.runtime?.onMessage?.addListener?.((msg: RuntimeMessage) => {
  if (msg?.type === "MUTEJOT_BROADCAST_UPDATE") {
    void refresh(msg.reason === "caption");
  }
});

subscribeThemePreference((theme) => {
  currentTheme = theme;
  applyThemeToDocument(theme);
  render();
});

subscribeLanguagePreference((lang) => {
  currentLang = lang;
  render();
});

void (async () => {
  bindAccessibleValidation(document);
  const [theme, lang] = await Promise.all([
    loadThemePreference(),
    loadLanguagePreference(detectDefaultLanguage()),
  ]);
  currentTheme = theme;
  currentLang = lang;
  applyThemeToDocument(theme);
  render();
  await refresh();
  document.documentElement.dataset.mutejotReady = "1";
})();
