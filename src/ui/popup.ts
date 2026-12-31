/**
 * Toolbar Popup Controller (`src/ui/popup.ts`).
 *
 * - Displays active meeting capture status, live utterance & speaker counts, and CC-off nudge.
 * - Provides 1-click Pause/Resume, ⭐ Highlight, ✅ Action, synchronous Open Sidebar, and Meeting Vault.
 * - Lists the 5 most recent local meetings stored in IndexedDB `mutejot_db`.
 */
import { clearChildren, el } from "../shared/dom-safe.js";
import { detectDefaultLanguage, getPlatformLabel, t } from "../shared/i18n.js";
import {
  applyDocumentLanguage,
  applyThemeToDocument,
  cycleThemePreference,
  ext,
  formatThemeButtonLabel,
  loadLanguagePreference,
  loadThemePreference,
  openHubTab,
  openSidebarSync,
  saveLanguagePreference,
  saveThemePreference,
  sendRuntimeMessage,
  subscribeLanguagePreference,
  subscribeThemePreference,
  supportsSidebarApi,
} from "../shared/platform.js";
import {
  formatDuration,
  formatIsoDate,
  type ActiveSessionState,
  type MeetingRecord,
  type RuntimeMessage,
  type ThemePreference,
  type UiLanguage,
} from "../shared/types.js";
import { listMeetings } from "../storage/meeting-db.js";

let currentLang: UiLanguage = detectDefaultLanguage();
let currentTheme: ThemePreference = "auto";
let cachedWindowId: number | undefined;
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
let recentMeetings: MeetingRecord[] = [];
let toastTimer: ReturnType<typeof setTimeout> | null = null;

const brandTitle = document.getElementById("brand-title")!;
const brandSub = document.getElementById("brand-sub")!;
const btnLang = document.getElementById("btn-lang") as HTMLButtonElement;
const btnTheme = document.getElementById("btn-theme") as HTMLButtonElement;
const statusBadge = document.getElementById("status-badge")!;
const statusText = document.getElementById("status-text")!;
const platformPill = document.getElementById("platform-pill")!;
const activeTitleEl = document.getElementById("active-title")!;
const activeStatsEl = document.getElementById("active-stats")!;
const ccNudgeEl = document.getElementById("cc-nudge")!;
const btnToggle = document.getElementById("btn-toggle-capture") as HTMLButtonElement;
const btnHighlight = document.getElementById("btn-highlight") as HTMLButtonElement;
const btnAction = document.getElementById("btn-action") as HTMLButtonElement;
const btnSidebar = document.getElementById("btn-sidebar") as HTMLButtonElement;
const recentLabel = document.getElementById("recent-label")!;
const btnOpenHub = document.getElementById("btn-open-hub") as HTMLButtonElement;
const recentListEl = document.getElementById("recent-list")!;
const toastEl = document.getElementById("popup-toast")!;

function showToast(message: string): void {
  toastEl.textContent = message;
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 2200);
}

function render(): void {
  applyDocumentLanguage(currentLang, t(currentLang, "pageTitlePopup"));
  brandTitle.textContent = t(currentLang, "brandName");
  brandSub.textContent = t(currentLang, "brandSub");
  btnLang.textContent = t(currentLang, "langToggle");
  recentLabel.textContent = t(currentLang, "recentMeetings");
  btnOpenHub.textContent = t(currentLang, "openHub");
  btnHighlight.textContent = `⭐ ${t(currentLang, "quickHighlight")}`;
  btnAction.textContent = `✅ ${t(currentLang, "quickAction")}`;
  btnSidebar.textContent = t(currentLang, "openSidebar");

  const themeUi = formatThemeButtonLabel(currentLang, currentTheme, true);
  btnTheme.textContent = themeUi.text;
  btnTheme.setAttribute("aria-label", themeUi.ariaLabel);

  // Status badge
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

  platformPill.textContent = getPlatformLabel(activeState.platform, currentLang);
  activeTitleEl.textContent = activeState.title || t(currentLang, "waitingCaptionsPopup");

  clearChildren(activeStatsEl);
  activeStatsEl.appendChild(
    el("span", { text: `${activeState.utteranceCount} ${t(currentLang, "utterancesUnit")}` }),
  );
  activeStatsEl.appendChild(
    el("span", { text: `${activeState.speakerCount} ${t(currentLang, "speakersUnit")}` }),
  );

  // Show gentle nudge if on a meeting tab but CC isn't turned on yet
  const showNudge =
    activeState.status === "live" &&
    Boolean(activeState.platform) &&
    !activeState.captionsDetected &&
    activeState.utteranceCount === 0;
  ccNudgeEl.hidden = !showNudge;
  if (showNudge) {
    ccNudgeEl.textContent = t(currentLang, "captionsOffHint");
  }

  const hasSession = activeState.status !== "idle";
  btnToggle.disabled = !hasSession;
  btnToggle.textContent =
    activeState.status === "paused" ? `▶ ${t(currentLang, "resume")}` : `⏸ ${t(currentLang, "pause")}`;
  btnHighlight.disabled = !activeState.meetingId;
  btnAction.disabled = !activeState.meetingId;

  // Recent 5 meetings
  clearChildren(recentListEl);
  if (recentMeetings.length === 0) {
    recentListEl.appendChild(el("div", { className: "empty-state", text: t(currentLang, "noMeetings") }));
    return;
  }

  for (const m of recentMeetings.slice(0, 5)) {
    const dateStr = formatIsoDate(m.startedAt);
    const dur = formatDuration(m.startedAt, m.endedAt);
    const itemBtn = el(
      "button",
      {
        type: "button",
        className: "meeting-item",
        on: {
          click: () => {
            void openHubTab(m.id);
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
    recentListEl.appendChild(itemBtn);
  }
}

async function refreshData(): Promise<void> {
  const [stateRes, meetings] = await Promise.all([
    sendRuntimeMessage({ type: "MUTEJOT_GET_ACTIVE_STATE" }),
    listMeetings().catch(() => [] as MeetingRecord[]),
  ]);
  if (stateRes.state) activeState = stateRes.state;
  recentMeetings = meetings;
  render();
}

// Event Handlers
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

btnToggle.addEventListener("click", async () => {
  const action = activeState.status === "paused" ? "resume" : "pause";
  const res = await sendRuntimeMessage({ type: "MUTEJOT_TOGGLE_CAPTURE", action });
  if (res.state) activeState = res.state;
  render();
});

btnHighlight.addEventListener("click", async () => {
  const res = await sendRuntimeMessage({ type: "MUTEJOT_QUICK_TAG", tag: "highlight" });
  showToast(res.ok ? `⭐ ${t(currentLang, "taggedToast")}` : t(currentLang, "noActiveLineToast"));
});

btnAction.addEventListener("click", async () => {
  const res = await sendRuntimeMessage({ type: "MUTEJOT_QUICK_TAG", tag: "action" });
  showToast(res.ok ? `✅ ${t(currentLang, "taggedToast")}` : t(currentLang, "noActiveLineToast"));
});

// Synchronous user-gesture openSidebarSync() — ZERO await before calling!
btnSidebar.addEventListener("click", () => {
  if (supportsSidebarApi()) {
    const result = openSidebarSync(cachedWindowId);
    if (result.invoked) {
      if (result.promise) {
        result.promise.then(
          () => window.close(),
          () => {
            showToast(t(currentLang, "sidebarUnavailable"));
            void openHubTab(activeState.meetingId);
          },
        );
      } else {
        window.close();
      }
      return;
    }
  }
  showToast(t(currentLang, "sidebarUnavailable"));
  void openHubTab(activeState.meetingId);
});

btnOpenHub.addEventListener("click", () => {
  void openHubTab(activeState.meetingId);
});

// Live updates while popup is open
ext?.runtime?.onMessage?.addListener?.((msg: RuntimeMessage) => {
  if (msg?.type === "MUTEJOT_BROADCAST_UPDATE") {
    void refreshData();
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

// Pre-cache current windowId immediately (before awaiting storage) for Chromium synchronous sidePanel.open
try {
  void Promise.resolve(ext?.windows?.getCurrent?.()).then((win: { id?: number } | undefined) => {
    if (typeof win?.id === "number") cachedWindowId = win.id;
  });
} catch {
  // ignore
}

// Initialize
void (async () => {
  const [theme, lang] = await Promise.all([
    loadThemePreference(),
    loadLanguagePreference(detectDefaultLanguage()),
  ]);
  currentTheme = theme;
  currentLang = lang;
  applyThemeToDocument(theme);
  await refreshData();
})();
