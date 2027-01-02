# Chrome Web Store Listing — MuteJot — No-Bot Local Meeting Notes

> Last Updated: 2027-01-02

## Store Listing

**Extension Name** [REQUIRED]
MuteJot — No-Bot Local Meeting Notes

**Short Description** [REQUIRED]
No bot joins your call. Quietly save live meeting captions locally and turn them into clear summaries & action items in one click.

**Detailed Description** [REQUIRED]
Tired of awkward AI bots joining your client meetings and uploading private conversations to third-party servers? MuteJot quietly saves live meeting captions right on your computer and turns them into clear summaries and action items in one click — with zero bots in the call and no account required.

Just turn on native closed captions (CC) in Google Meet, Microsoft Teams, or Zoom Web, and MuteJot organizes the conversation privately in your browser.

Key Benefits:
• No Bot Joins Your Call — Works silently in your browser tab without adding a guest participant or posting notices in meeting chat. Automatically merges rolling live captions by speaker.
• Instant Offline Summaries (No API Key Needed) — Click Generate Summary anytime to extract key decisions, action items with owners and deadlines, starred highlights, open questions, and speaker talk-share — 100% locally with zero network requests.
• Optional Bring-Your-Own-Key (BYOK) AI & Local Ollama — Connect your own OpenAI (or compatible services like DeepSeek, Groq, or OpenRouter), Anthropic Claude, Google Gemini, or local Ollama directly from your browser. Choose from 6 summary templates including Executive Brief, Action Items, Sales Discovery, Engineering Standup, Bilingual Notes, and Follow-up Email.
• Highlight Key Moments Live — Use the collapsible floating control pill on your meeting tab (or Alt+Shift+H) to star highlights and flag action items, or open Chrome's Side Panel to search captions and jot quick notes.
• Five Free Offline Exports — Download clean Markdown (.md + 1-click copy for Notion and Obsidian), native Microsoft Word (.docx) with speaker tables, standard .srt and .vtt subtitle files, interactive single-file HTML (prints cleanly to A4 PDF), and portable JSON backups.
• Test Offline in 5 Seconds — Open the Meeting Vault and click Load Demo, or import any existing .srt, .vtt, or .txt transcript to try summaries and exports right away.

Privacy Guarantee:
By default, MuteJot never sends your meeting captions or summaries over the internet. Everything stays inside your browser on your own computer. Optional BYOK AI requests go straight to the endpoint you choose only after you approve access for that specific host.

Support & Feedback:
Homepage: https://isot.si/mutejot/
Privacy Policy: https://isot.si/mutejot/privacy/
Contact: hello@isot.si

**Category** [REQUIRED]
Productivity

**Single Purpose** [REQUIRED]
Quietly saves live closed captions from browser meetings (Google Meet, Microsoft Teams, Zoom Web) locally on the user's device, generates offline or optional user-configured AI summaries, and exports meeting notes to Word, Markdown, SRT/VTT, and HTML.

**Primary Language** [REQUIRED]
English (with built-in Simplified Chinese `zh_CN` localization)

---

## Graphics & Assets

> **Chrome Web Store Upload Note**: Upload the 3 purified desktop screenshots under `assets/cws-screenshots/` (1280×800 PNG) plus `assets/store-screenshots/promo-small-440x280.png` (440×280 PNG). Existing `assets/store-screenshots/01..03` remain intact for Firefox AMO / Edge archives.

| Asset | Dimensions | Status | Filename |
|-------|-----------|--------|----------|
| Store Icon [REQUIRED] | 128×128 PNG (CWS) / 300×300 PNG (Edge) | Ready | `extension/icons/icon-128.png` / `assets/store-screenshots/edge-logo-300x300.png` |
| Small Promo Tile [RECOMMENDED] | 440×280 PNG | Ready | `assets/store-screenshots/promo-small-440x280.png` |
| Screenshot 1 [REQUIRED] | 1280×800 | Ready | `assets/cws-screenshots/01-silent-meeting-captions-and-live-sidebar.png` |
| Screenshot 2 [RECOMMENDED] | 1280×800 | Ready | `assets/cws-screenshots/02-offline-and-byok-ai-meeting-summaries.png` |
| Screenshot 3 [RECOMMENDED] | 1280×800 | Ready | `assets/cws-screenshots/03-five-offline-exporters-and-privacy-vault.png` |

### Screenshot Notes
1. **Screenshot 1**: Live Google Meet call view with MuteJot's non-intrusive floating control pill and Chrome Side Panel displaying real-time speaker-grouped captions, 1-click highlight/action tags, and live talk share.
2. **Screenshot 2**: MuteJot Meeting Vault showing a structured offline meeting summary (decisions, action item checkboxes, open questions) alongside the optional direct BYOK AI / local Ollama providers and 6 built-in prompt templates.
3. **Screenshot 3**: Export hub highlighting Word (`.docx`), Markdown (`.md`), SRT/VTT subtitles, interactive A4 print-ready HTML, and the private local Meeting Vault with portable JSON backup — all generated locally with zero cloud uploads.

---

## Permissions Justification

| Permission | Type | Justification |
|------------|------|---------------|
| `storage` | permissions | Persists active meeting capture state across background wakeups, theme/language preferences, and optional user-entered BYOK AI provider settings strictly in local browser storage (never synced to cloud). |
| `unlimitedStorage` | permissions | Allows users to store long multi-hour meeting transcripts and summaries locally on their device without hitting the default 5 MB storage quota. |
| `tabs` | permissions | Identifies the active meeting tab to synchronize the floating control pill, detects when the user closes or navigates away from a meeting tab to cleanly stop recording, and opens the full-page Meeting Vault tab. |
| `sidePanel` | permissions | Displays the real-time live caption feed, keyword search, quick tagging, and offline summary drawer in Chrome's native Side Panel alongside active calls. |
| `https://meet.google.com/*`, `https://teams.microsoft.com/*`, `https://teams.cloud.microsoft/*`, `https://teams.live.com/*`, `https://*.zoom.us/*`, `https://app.zoom.us/*` | host_permissions | Scoped exclusively to the three supported browser meeting platforms (Google Meet, Microsoft Teams Web including `teams.cloud.microsoft` and `teams.live.com`, and Zoom Web including `app.zoom.us`) so MuteJot can observe live closed captions directly on the meeting tab without adding a meeting bot. Zero broad wildcards are requested at install. |
| `https://api.openai.com/*`, `https://api.anthropic.com/*`, `https://generativelanguage.googleapis.com/*` | optional_host_permissions | Not requested at install. Declared for MuteJot's built-in cloud BYOK AI presets (OpenAI, Anthropic Claude, Google Gemini); requested dynamically for a single chosen origin only when the user explicitly clicks Test Connection or Generate Summary in BYOK mode. |
| `http://127.0.0.1/*`, `http://localhost/*` | optional_host_permissions | Not requested at install. Requested dynamically only when the user explicitly configures and invokes a local on-device Ollama server (`127.0.0.1` or `localhost`). |
| `https://*/*` | optional_host_permissions | Not requested at install and NEVER requested as a wildcard at runtime. Declared solely so users who enter a custom HTTPS OpenAI-compatible AI endpoint (such as DeepSeek, Groq, OpenRouter, or a self-hosted enterprise HTTPS gateway) can grant single-origin runtime access (`https://<chosen-host>/*`) via Chrome's permission prompt upon clicking Test Connection or Generate Summary. |

---

## Privacy & Data Use

### Data Collection

**Does the extension collect user data?** No

MuteJot operates 100% locally by default. No personal data, meeting transcripts, browsing history, or telemetry are ever collected by the developer or sent to developer servers.

| Data Type | Collected? | Transmitted Off-Device? | Purpose | Shared with Third Parties? |
|-----------|-----------|------------------------|---------|---------------------------|
| Personally identifiable info | No | No | N/A | No |
| Health info | No | No | N/A | No |
| Financial info | No | No | N/A | No |
| Authentication info | No | No | Optional user-supplied AI API keys stay strictly in local `storage.local` and are never exported | No |
| Personal communications | No | Only if user triggers optional BYOK cloud AI | Stored locally in IndexedDB on the user's device for meeting notes & offline summaries | No (direct user-chosen API only if opted in) |
| Location | No | No | N/A | No |
| Web history | No | No | Sanitized meeting room URLs (passwords/tokens stripped) stored locally only | No |
| User activity | No | No | N/A | No |
| Website content | No | Only if user triggers optional BYOK cloud AI | Live closed captions from supported meeting tabs stored locally on device | No |

### Data Use Certification
- [x] Data is NOT sold to third parties
- [x] Data is NOT used for purposes unrelated to the extension's core functionality
- [x] Data is NOT used for creditworthiness or lending purposes

---

## Privacy Policy

**Privacy Policy URL** [REQUIRED]
https://isot.si/mutejot/privacy/

### Hosted Privacy Policy Text

> **Privacy Policy for MuteJot**
>
> Last updated: 2026-12-31
>
> MuteJot ("MuteJot — No-Bot Local Meeting Notes") does not collect, sell, rent, or transmit your personal data, meeting captions, or browsing activity to the developer or any analytics service.
>
> 1. **100% Local Default Operation**: Live captions from Google Meet, Microsoft Teams Web, and Zoom Web — plus built-in offline summaries and all exports — are processed and stored exclusively inside your browser on your own device (`IndexedDB` and `storage.local`).
> 2. **Optional BYOK AI Direct Requests**: If you optionally configure your own AI provider (OpenAI/compatible, Anthropic, Gemini, or local Ollama) and click Generate Summary in BYOK mode, MuteJot asks your browser for permission to access that specific endpoint origin and sends only the selected meeting transcript directly to the provider you configured. No intermediary server is ever involved.
> 3. **API Key Protection**: Optional API keys are stored solely in local browser storage, masked in the interface, excluded from all exports and backups, and can be cleared in one click.
> 4. **Zero Telemetry & Full Deletion Control**: MuteJot contains zero analytics, tracking scripts, or user accounts. You can permanently delete any meeting locally at any time or remove all data by uninstalling the extension.
> 5. **Contact**: `hello@isot.si`

---

## Distribution & Developer Info

- **Visibility**: Public · **Regions**: All regions
- **Publisher Name**: showhoo
- **Contact Email**: hello@isot.si
- **Homepage URL**: https://isot.si/mutejot/
- **Support URL**: https://github.com/showhoo/mutejot/issues

---

## Version History

| Version | Date | Changes | Status |
|---------|------|---------|--------|
| 0.1.0 | 2027-01-02 | Initial dual-browser MV3 release prepared for Chrome Web Store: no-bot live caption capture for Google Meet, Microsoft Teams Web, and Zoom Web; streaming caption deduplication & speaker stats; 100% offline instant summary engine; optional direct BYOK AI & local Ollama client with 6 templates; 5 offline exporters (Markdown, native Word .docx, SRT/VTT, interactive HTML/PDF, JSON backup); purified CWS desktop screenshots & complete permission justifications. | Ready for CWS Submission |
