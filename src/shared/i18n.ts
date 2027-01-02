/**
 * Full English + Simplified Chinese UI Localization (`src/shared/i18n.ts`).
 *
 * Follows plain-language benefit-first copy guidelines for user-facing labels.
 */
import type {
  MeetingPlatform,
  SummaryTemplateId,
  UiLanguage,
  UtteranceTag,
} from "./types.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
const g = globalThis as Record<string, any>;

export function detectDefaultLanguage(): UiLanguage {
  try {
    const uiLang =
      g.browser?.i18n?.getUILanguage?.() ??
      g.chrome?.i18n?.getUILanguage?.() ??
      (typeof navigator !== "undefined" ? navigator.language : "en");
    if (typeof uiLang === "string" && /^zh/i.test(uiLang)) {
      return "zh-CN";
    }
  } catch {
    // ignore
  }
  return "en";
}

export interface TemplateMetadata {
  id: SummaryTemplateId;
  enName: string;
  zhName: string;
  enDesc: string;
  zhDesc: string;
}

export const SUMMARY_TEMPLATES: readonly TemplateMetadata[] = [
  {
    id: "executive",
    enName: "Executive Brief",
    zhName: "高管精简摘要",
    enDesc: "Key outcomes, decisions, action items & speaker share",
    zhDesc: "核心结论、已定决策、待办清单与发言占比",
  },
  {
    id: "actions",
    enName: "Action Items & Owners",
    zhName: "待办清单与负责人",
    enDesc: "Focused task checklist with owners and due dates",
    zhDesc: "聚焦可执行待办、负责人与截止时间",
  },
  {
    id: "sales-discovery",
    enName: "Sales / Client Discovery",
    zhName: "销售 / 客户需求访谈",
    enDesc: "Pain points, goals, objections & next steps",
    zhDesc: "客户痛点、核心诉求、疑问顾虑与下一步推进",
  },
  {
    id: "eng-standup",
    enName: "Engineering Standup",
    zhName: "研发站会同步",
    enDesc: "Progress, blockers, decisions & follow-ups",
    zhDesc: "当前进展、阻塞风险、技术决策与跟进项",
  },
  {
    id: "bilingual",
    enName: "Bilingual Notes (EN + 中文)",
    zhName: "中英双语纪要",
    enDesc: "Structured meeting minutes in English & Simplified Chinese",
    zhDesc: "结构化中英双语对照会议纪要",
  },
  {
    id: "followup-email",
    enName: "Follow-up Email Draft",
    zhName: "会后跟进邮件草稿",
    enDesc: "Ready-to-send recap email with next steps",
    zhDesc: "可直接发出的会后总结与下一步确认邮件",
  },
];

export function getTemplateLabel(id: SummaryTemplateId, lang: UiLanguage): string {
  const found = SUMMARY_TEMPLATES.find((t) => t.id === id) ?? SUMMARY_TEMPLATES[0]!;
  return lang === "zh-CN" ? found.zhName : found.enName;
}

export function getPlatformLabel(platform: MeetingPlatform | null, lang: UiLanguage): string {
  switch (platform) {
    case "google-meet":
      return "Google Meet";
    case "microsoft-teams":
      return "Microsoft Teams";
    case "zoom-web":
      return "Zoom Web";
    case "imported":
      return lang === "zh-CN" ? "导入逐字稿" : "Imported";
    case "manual":
      return lang === "zh-CN" ? "手动笔记" : "Manual Note";
    default:
      return lang === "zh-CN" ? "未在会议中" : "No active call";
  }
}

export function getTagLabel(tag: UtteranceTag, lang: UiLanguage): string {
  const map: Record<UtteranceTag, { en: string; zh: string }> = {
    none: { en: "All", zh: "全部" },
    highlight: { en: "Highlight", zh: "重点" },
    action: { en: "Action", zh: "待办" },
    decision: { en: "Decision", zh: "决策" },
    question: { en: "Question", zh: "待确认" },
  };
  const entry = map[tag] ?? map.none;
  return lang === "zh-CN" ? entry.zh : entry.en;
}

export function getTagIcon(tag: UtteranceTag): string {
  switch (tag) {
    case "highlight":
      return "⭐";
    case "action":
      return "✅";
    case "decision":
      return "📌";
    case "question":
      return "❓";
    default:
      return "";
  }
}

const STRINGS: Record<UiLanguage, Record<string, string>> = {
  en: {
    brandName: "MuteJot",
    brandSub: "No-Bot Local Meeting Notes",
    pageTitlePopup: "MuteJot — Local Meeting Notes",
    pageTitleSidebar: "MuteJot Live Sidebar",
    pageTitleSidePanel: "MuteJot Live Side Panel",
    pageTitleHub: "MuteJot — Local Meeting Vault & Summary Studio",
    waitingCaptionsPopup: "Waiting for Meet / Teams / Zoom captions...",
    statusLive: "Live · Local Only",
    statusPaused: "Paused",
    statusIdle: "Ready · Zero Cloud",
    captionsOffHint: "Turn on native CC captions in your call so MuteJot can save them quietly.",
    captionsReady: "Saving live captions locally",
    utterancesUnit: "lines",
    speakersUnit: "speakers",
    wordsUnit: "words",
    pause: "Pause",
    resume: "Resume",
    stopCall: "Finish Call",
    quickHighlight: "Highlight",
    quickAction: "Action",
    quickDecision: "Decision",
    quickQuestion: "Question",
    openSidebar: "Open Sidebar",
    openSidePanel: "Open Side Panel",
    openHub: "Meeting Vault",
    openHubCompact: "Vault",
    popupIdleGuide: "Join Google Meet, Teams, or Zoom and turn on CC captions — saved locally with zero bots.",
    popupQuickDemo: "Load Demo in Vault",
    recentMeetings: "Recent Meetings",
    noMeetings: "No meetings saved yet. Join Google Meet, Teams, or Zoom with CC turned on—or load a demo meeting to try offline notes.",
    noMatchingMeetings: "No meetings match your current search or source filter.",
    sidebarUnavailable: "Sidebar is unavailable in this browser — opening Meeting Vault instead.",
    sidePanelUnavailable: "Side Panel is unavailable in this browser — opening Meeting Vault instead.",
    searchMeetings: "Search meetings...",
    searchTranscript: "Filter captions by keyword...",
    allPlatforms: "All Sources",
    allSpeakers: "All Speakers",
    allTags: "All Tags",
    noteTagNone: "Note",
    newManualMeeting: "+ Manual Note",
    loadDemo: "Demo",
    loadDemoFull: "Load Demo Meeting",
    importFile: "Import",
    importTranscriptFull: "Import Transcript",
    deleteMeeting: "Delete",
    confirmDeleteTitle: "Delete this meeting locally?",
    confirmDeleteBody: "All saved captions and summaries for this meeting will be permanently removed from your device.",
    cancel: "Cancel",
    confirmDeleteBtn: "Delete Permanently",
    meetingTitlePlaceholder: "Meeting title",
    addNoteSpeakerPlaceholder: "Speaker (You)",
    addNoteTextPlaceholder: "Add a note or action...",
    addNoteBtn: "Add Line",
    noteRequiredError: "Please enter a note before adding.",
    clearFilters: "Clear filters",
    showingFilteredLines: "Showing {shown} of {total} lines",
    noMatchingCaptions: "No captions match your current search or filters.",
    copyLine: "Copy line",
    copiedLine: "Copied caption line!",
    editLine: "Edit line",
    deleteLine: "Delete line",
    lineDeleted: "Caption line deleted",
    saveEdit: "Save",
    editLineEmptyError: "Caption text cannot be empty.",
    renameSpeakerTitle: "Rename speaker in this meeting",
    renameSpeakerBody: "Updates every line spoken by \"{name}\" in this meeting.",
    renameSpeakerLabel: "New speaker name",
    renameSpeakerBtn: "Rename All",
    renameSpeakerAction: "Rename speaker",
    renameSpeakerError: "Enter a speaker name before saving.",
    renameSpeakerSuccess: "Renamed speaker on {count} lines",
    exportBarLabel: "Offline Export",
    copyMarkdown: "Copy MD",
    copiedMarkdown: "Copied Markdown!",
    copySummary: "Copy Summary",
    copiedSummary: "Copied summary!",
    exportMd: "Markdown (.md)",
    exportDocx: "Word (.docx)",
    exportSrt: "Subtitles (.srt)",
    exportVtt: "WebVTT (.vtt)",
    exportHtml: "HTML / PDF",
    exportBackup: "Backup (.json)",
    summaryTitle: "Meeting Summary",
    modeOffline: "Offline Instant (Zero API)",
    modeByok: "BYOK AI (Direct)",
    byokStatusConfigured: "Direct BYOK: {provider} · {model}",
    byokStatusMissing: "BYOK needs an API key or Ollama endpoint.",
    byokOpenSettings: "Configure AI",
    byokKeyCleared: "Saved API key cleared from this device.",
    generateSummary: "Generate Summary",
    generating: "Generating...",
    cancelGenerate: "Stop",
    generationCancelled: "Summary generation stopped.",
    byokSettings: "AI Settings",
    byokDialogTitle: "Optional BYOK AI Settings",
    byokPrivacyNote: "Optional. Your API key is saved only in this browser's local storage, masked in the UI, and never exported or sent anywhere except the endpoint you configure.",
    byokProvider: "AI Provider",
    providerOpenai: "OpenAI / Compatible (DeepSeek, Groq, OpenRouter)",
    providerAnthropic: "Anthropic Claude",
    providerGemini: "Google Gemini",
    providerOllama: "Local Ollama (127.0.0.1:11434)",
    byokBaseUrl: "Endpoint Base URL",
    byokBaseUrlHint: "Use https:// for cloud APIs, or http://127.0.0.1:11434 for local Ollama.",
    byokBaseUrlError: "Enter a valid https:// URL (or http://127.0.0.1 / http://localhost for local Ollama).",
    byokModel: "Model Name",
    byokModelError: "Enter a model name (e.g. gpt-4o-mini, claude-3-5-sonnet-latest, gemini-2.5-flash, llama3.2).",
    byokApiKey: "API Key (leave blank for Ollama)",
    byokKeySaved: "Saved locally: ",
    byokClearKey: "Clear Key",
    byokTestBtn: "Test Connection",
    byokTesting: "Testing...",
    byokTestOk: "Connection verified! Ready to summarize.",
    byokTestFail: "Connection failed: ",
    saveSettings: "Save Settings",
    byokPermDenied: "Origin permission was declined. You can still use 100% Offline Instant Summary anytime.",
    byokNeedsConfig: "Please configure your AI provider and API key in AI Settings first.",
    clipboardUnavailable: "Clipboard unavailable in this context.",
    quotaExceededToast: "Local storage is full. Export and delete older meetings to free space.",
    ariaSearchMeetings: "Search saved meetings",
    ariaSearchTranscript: "Filter captions by keyword",
    ariaNoteSpeaker: "Speaker name",
    ariaNoteText: "Manual note text",
    ariaFilterSource: "Filter meetings by source",
    ariaFilterSpeaker: "Filter captions by speaker",
    ariaFilterTag: "Filter captions by tag",
    ariaNoteTag: "Note tag",
    ariaSummaryEngine: "Summary engine",
    ariaSummaryTemplate: "Summary template",
    ariaMeetingTitle: "Meeting title",
    ariaCloseSummary: "Close summary",
    ariaHudControls: "MuteJot live caption controls",
    hudBrandCollapsed: "MuteJot",
    speakerShare: "Speaker Share",
    noUtterancesYet: "No captions captured yet. Turn on CC in your meeting, or add a manual note below.",
    noSummaryYet: "Click Generate Summary to create clear decisions, action items, and speaker insights in one click — 100% offline by default.",
    importSuccess: "Imported locally!",
    importFailed: "Could not import file: ",
    importEmptyError: "No readable captions or meetings were found in that file.",
    importTooLargeError: "File exceeds the 25 MB local import limit.",
    demoLoaded: "Loaded sample meeting for instant offline walkthrough.",
    themeAuto: "Auto",
    themeLight: "Light",
    themeDark: "Dark",
    langToggle: "中文",
    savedToast: "Saved locally",
    taggedToast: "Tagged latest line",
    noActiveLineToast: "No live caption line yet to tag",
    hubWelcomeTitle: "Quiet, private meeting notes — right on your computer",
    hubWelcomeBody: "No bot joins your call. Select a meeting on the left, load a demo meeting, or import a .srt / .vtt / .txt transcript to try offline summaries and Word/Markdown export.",
    hudLive: "Live",
    hudPaused: "Paused",
    hudTurnOnCc: "Turn on CC",
    hudMinimize: "Minimize MuteJot pill",
    hudExpand: "Expand MuteJot pill",
    loadMoreCaptions: "Show more captions ({count} remaining)",
    loadEarlierCaptions: "Show earlier captions ({count} more)",
    linkHomeLabel: "isot.si/mutejot",
    linkHomeUrl: "https://isot.si/mutejot/",
    linkPrivacyLabel: "Privacy",
    linkPrivacyUrl: "https://isot.si/mutejot/privacy/",
    ariaBrandLinks: "MuteJot official website and privacy policy",
  },
  "zh-CN": {
    brandName: "默记 MuteJot",
    brandSub: "免机器人本地会议记字幕",
    pageTitlePopup: "默记 MuteJot — 本地会议记字幕",
    pageTitleSidebar: "默记 MuteJot 实时字幕侧边栏",
    pageTitleSidePanel: "默记 MuteJot 实时字幕侧边栏",
    pageTitleHub: "默记 MuteJot — 本地会议库与纪要工作台",
    waitingCaptionsPopup: "等待 Google Meet / Teams / Zoom 字幕...",
    statusLive: "记录中 · 仅存本机",
    statusPaused: "已暂停",
    statusIdle: "就绪 · 零云端",
    captionsOffHint: "请在会议底部点一下「字幕 / CC」按钮，默记会自动悄悄保存。",
    captionsReady: "正在本机静默保存实时字幕",
    utterancesUnit: "条字幕",
    speakersUnit: "位发言人",
    wordsUnit: "字/词",
    pause: "暂停",
    resume: "继续",
    stopCall: "结束本场",
    quickHighlight: "标重点",
    quickAction: "记待办",
    quickDecision: "定决策",
    quickQuestion: "待确认",
    openSidebar: "打开侧边栏",
    openSidePanel: "打开侧边栏",
    openHub: "全部会议库",
    openHubCompact: "会议库",
    popupIdleGuide: "加入 Google Meet、Teams 或 Zoom 并开启 CC 字幕，默记会自动在本地静默记录。",
    popupQuickDemo: "加载演示会议体验",
    recentMeetings: "最近会议",
    noMeetings: "还没有保存的会议。在 Google Meet、Teams 或 Zoom 里打开字幕即可自动记录，也可一键加载演示会议体验。",
    noMatchingMeetings: "没有符合当前搜索或来源筛选条件的会议。",
    sidebarUnavailable: "当前浏览器不支持侧边栏，已为您打开会议工作台。",
    sidePanelUnavailable: "当前浏览器不支持侧边栏，已为您打开会议工作台。",
    searchMeetings: "搜索会议标题或内容...",
    searchTranscript: "按关键词筛选字幕...",
    allPlatforms: "全部来源",
    allSpeakers: "全部发言人",
    allTags: "全部标签",
    noteTagNone: "普通笔记",
    newManualMeeting: "+ 手动笔记",
    loadDemo: "加载演示",
    loadDemoFull: "加载演示会议",
    importFile: "导入",
    importTranscriptFull: "导入逐字稿",
    deleteMeeting: "删除",
    confirmDeleteTitle: "确认删除这场本地会议记录？",
    confirmDeleteBody: "这场会议的全部字幕和纪要将从你的设备中永久删除，无法恢复。",
    cancel: "取消",
    confirmDeleteBtn: "永久删除",
    meetingTitlePlaceholder: "输入会议标题",
    addNoteSpeakerPlaceholder: "发言人（我）",
    addNoteTextPlaceholder: "随手记要点、决策或待办...",
    addNoteBtn: "添加记录",
    noteRequiredError: "请输入内容后再添加记录。",
    clearFilters: "清空筛选",
    showingFilteredLines: "已筛选显示 {shown} / {total} 条字幕",
    noMatchingCaptions: "没有符合当前关键词或标签筛选条件的字幕。",
    copyLine: "复制本条",
    copiedLine: "已复制该条字幕！",
    editLine: "编辑字幕",
    deleteLine: "删除字幕",
    lineDeleted: "已删除该条字幕",
    saveEdit: "保存",
    editLineEmptyError: "字幕内容不能为空。",
    renameSpeakerTitle: "批量修改本场发言人姓名",
    renameSpeakerBody: "将本场会议中所有「{name}」的发言统一改为新名称。",
    renameSpeakerLabel: "新发言人名称",
    renameSpeakerBtn: "全部替换",
    renameSpeakerAction: "重命名发言人",
    renameSpeakerError: "请输入新的发言人名称。",
    renameSpeakerSuccess: "已统一替换 {count} 条发言人名称",
    exportBarLabel: "纯本地导出",
    copyMarkdown: "复制 MD",
    copiedMarkdown: "已复制 Markdown！",
    copySummary: "复制纪要",
    copiedSummary: "已复制会议纪要！",
    exportMd: "Markdown (.md)",
    exportDocx: "Word (.docx)",
    exportSrt: "字幕 (.srt)",
    exportVtt: "WebVTT (.vtt)",
    exportHtml: "网页 / 打印 PDF",
    exportBackup: "备份 (.json)",
    summaryTitle: "会议纪要",
    modeOffline: "离线纪要（免 Key）",
    modeByok: "自填 AI Key 直连",
    byokStatusConfigured: "BYOK 直连：{provider} · {model}",
    byokStatusMissing: "请先配置 API Key 或本地 Ollama 地址。",
    byokOpenSettings: "前往 AI 配置",
    byokKeyCleared: "已从本机清除保存的 API Key。",
    generateSummary: "一键生成纪要",
    generating: "正在生成...",
    cancelGenerate: "停止生成",
    generationCancelled: "已取消生成纪要。",
    byokSettings: "AI 配置",
    byokDialogTitle: "可选 BYOK 大模型直连配置",
    byokPrivacyNote: "纯可选功能。你的 API Key 仅保存在当前浏览器的本地存储中，界面自动掩码，绝不导出、绝不经过任何中转服务器。",
    byokProvider: "大模型服务商",
    providerOpenai: "OpenAI / 兼容接口（DeepSeek、Groq、OpenRouter）",
    providerAnthropic: "Anthropic Claude",
    providerGemini: "Google Gemini",
    providerOllama: "本地 Ollama（127.0.0.1:11434）",
    byokBaseUrl: "接口 Base URL",
    byokBaseUrlHint: "云端接口请用 https://，本地 Ollama 默认 http://127.0.0.1:11434。",
    byokBaseUrlError: "请输入有效的 https:// 地址（或本地 Ollama 的 http://127.0.0.1 / http://localhost）。",
    byokModel: "模型名称",
    byokModelError: "请输入模型名称（如 gpt-4o-mini、claude-3-5-sonnet-latest、gemini-2.5-flash、llama3.2）。",
    byokApiKey: "API Key（本地 Ollama 可留空）",
    byokKeySaved: "本地已存：",
    byokClearKey: "清除 Key",
    byokTestBtn: "测试连接",
    byokTesting: "正在测试...",
    byokTestOk: "连接测试通过！可直接生成纪要。",
    byokTestFail: "连接失败：",
    saveSettings: "保存配置",
    byokPermDenied: "未授予该接口域名权限。你仍可随时使用 100% 离线内置纪要。",
    byokNeedsConfig: "请先点击「AI 配置」填写模型服务与 API Key。",
    clipboardUnavailable: "当前环境无法访问剪贴板。",
    quotaExceededToast: "本地存储空间已满，请先导出并删除部分旧会议释放空间。",
    ariaSearchMeetings: "搜索本地会议记录",
    ariaSearchTranscript: "按关键词筛选字幕",
    ariaNoteSpeaker: "发言人名称",
    ariaNoteText: "手动笔记内容",
    ariaFilterSource: "按会议来源筛选",
    ariaFilterSpeaker: "按发言人筛选字幕",
    ariaFilterTag: "按标签筛选字幕",
    ariaNoteTag: "笔记标签",
    ariaSummaryEngine: "纪要生成引擎",
    ariaSummaryTemplate: "纪要模板",
    ariaMeetingTitle: "会议标题",
    ariaCloseSummary: "关闭纪要面板",
    ariaHudControls: "默记实时字幕悬浮控制栏",
    hudBrandCollapsed: "默记",
    speakerShare: "发言占比统计",
    noUtterancesYet: "还没有捕获到字幕。请在会议中开启 CC 字幕，或在下方手动记一条笔记。",
    noSummaryYet: "点击「一键生成纪要」，无需联网、无需 API Key 即可自动提炼决策、待办清单与发言占比。",
    importSuccess: "已导入到本地！",
    importFailed: "导入失败：",
    importEmptyError: "未在该文件中检测到有效字幕或会议记录。",
    importTooLargeError: "文件超过 25 MB 本地导入上限。",
    demoLoaded: "已加载演示会议，可立即体验离线纪要与五格式导出。",
    themeAuto: "自动",
    themeLight: "浅色",
    themeDark: "深色",
    langToggle: "EN",
    savedToast: "已保存至本机",
    taggedToast: "已为最新字幕打标",
    noActiveLineToast: "当前还没有可打标的实时字幕",
    hubWelcomeTitle: "不拉机器人进会，悄悄把字幕整理成清晰纪要",
    hubWelcomeBody: "在左侧选择一场会议，或点击「加载演示」/「导入文件」(.srt / .vtt / .txt)，5 秒即可离线体验自动纪要与 Word / Markdown 导出。",
    hudLive: "记录中",
    hudPaused: "已暂停",
    hudTurnOnCc: "请开 CC 字幕",
    hudMinimize: "收起默记悬浮胶囊",
    hudExpand: "展开默记悬浮胶囊",
    loadMoreCaptions: "加载更多字幕（剩余 {count} 条）",
    loadEarlierCaptions: "查看更早字幕（还有 {count} 条）",
    linkHomeLabel: "isot.si/mutejot",
    linkHomeUrl: "https://isot.si/zh/mutejot/",
    linkPrivacyLabel: "隐私",
    linkPrivacyUrl: "https://isot.si/zh/mutejot/privacy/",
    ariaBrandLinks: "默记 MuteJot 官网与隐私政策",
  },
};

export function t(lang: UiLanguage, key: string): string {
  return STRINGS[lang]?.[key] ?? STRINGS.en[key] ?? key;
}
