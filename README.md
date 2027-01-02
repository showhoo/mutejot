<p align="center"><img src="extension/icons/icon-128.png" width="96" alt="MuteJot"></p>

<h1 align="center">MuteJot (默记)</h1>

<p align="center"><b><a href="README.md">English</a></b> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a> · <a href="README.es.md">Español</a></p>

> **No bot joins your call. Quietly save live meeting captions on your computer and turn them into clear summaries & action items in one click — 100% locally.**

**MuteJot (默记)** (`mutejot@isot.si`) lets you keep full meeting notes from **Google Meet**, **Microsoft Teams**, and **Zoom Web** without inviting an awkward recording bot or uploading private calls to the cloud. Turn on native captions (CC) during your call, star key moments as you listen, and generate structured summaries and Word / Markdown / PDF exports right inside **Firefox 140+** (Desktop & Android `142+`) or **Chrome / Edge 120+**.

<p align="center"><b><a href="https://microsoftedge.microsoft.com/addons/detail/eimgmdeokmoiabeelmekhhiggelpglom">Install on Microsoft Edge</a></b> · <a href="https://isot.si/mutejot/">Homepage</a> · <a href="https://isot.si/mutejot/privacy/">Privacy Policy</a> · <a href="BUILD.md">AMO Build Guide</a> · <a href="CHROMEWEBSTORE.md">Chrome Web Store Spec</a> · <a href="LICENSE">License</a></p>

---

## Why People Use MuteJot

- **No Bot in Your Meeting**: Nobody sees an AI note-taker join the participant list or spam the chat. MuteJot quietly saves the live captions already on your screen and cleanly merges rolling updates by speaker.
- **100% Offline Instant Summaries (No API Key Needed)**: Click **Generate Summary** to pull out decisions, action items with owners & deadlines, starred highlights, open questions, and speaker talk-share — completely offline with zero network calls.
- **Optional Bring-Your-Own-Key (BYOK) AI & Local Ollama**: Prefer LLM rewrites? Optionally plug in your own **OpenAI** (or DeepSeek / Groq / OpenRouter compatible endpoint), **Anthropic Claude**, **Google Gemini**, or **Local Ollama** (`http://127.0.0.1:11434`). Six built-in bilingual templates included; your browser calls the endpoint directly with zero proxy server.
- **Tag Key Moments on the Fly**: Use the compact floating pill on your meeting tab (or `Alt+Shift+H`) to mark `⭐ Highlight`, `✅ Action`, `📌 Decision`, or `❓ Question`, or open the Live Sidebar to search and add quick manual notes.
- **Try Offline in 5 Seconds**: Open **Meeting Vault** and click **Load Demo**, or import any `.srt`, `.vtt`, or `.txt` transcript to test summaries and exports without joining a call.

---

## Five Zero-Dependency Offline Exporters

Every export runs locally inside your browser with zero cloud uploads and zero `downloads` permission required:

| # | Format | Highlights |
|---|---|---|
| 1 | **Markdown (`.md` + 1-Click Copy)** | YAML frontmatter, Action Items `- [ ]` checklist, speaker share table, and timestamped transcript ready for Notion, Obsidian, and GitHub |
| 2 | **Native Word (`.docx`)** | Pure-TS ECMA-376 OOXML generator with summary, speaker breakdown table, timestamped transcript, and A4 layout (Word / WPS / LibreOffice / Feishu compatible) |
| 3 | **Subtitles (`.srt` & `.vtt`)** | Exact `HH:MM:SS,mmm` / `HH:MM:SS.mmm` non-overlapping subtitle timelines with speaker prefixes |
| 4 | **Interactive HTML / A4 Print PDF (`.html`)** | Self-contained single file with speaker, tag, and keyword filters, light/dark toggle, and clean `@media print` A4 pagination |
| 5 | **Portable Backup (`.mutejot.json`)** | Safe local backup & hardened re-import (schema-checked, size-capped, prototype-safe, and guaranteed zero API keys) |

---

## Keyboard Shortcuts

| Action | Default Shortcut |
|---|---|
| Pause / Resume local caption capture | `Alt+Shift+M` |
| Quick-tag latest caption line as ⭐ Highlight | `Alt+Shift+H` |

---

## Technical Architecture & Privacy Guarantees

- **Minimal Permissions**: Declares only `storage`, `unlimitedStorage`, and `tabs` (plus `sidePanel` on Chromium). **Zero `downloads` permission** (exports via Blob `<a download>`) and **zero `<all_urls>` in `host_permissions`** (strictly scoped to `meet.google.com`, `teams.microsoft.com`, `teams.cloud.microsoft`, `teams.live.com`, `*.zoom.us`, and `app.zoom.us`).
- **On-Demand BYOK Permissions**: AI endpoints live strictly in `optional_host_permissions` and are requested synchronously for a single origin only if you opt into BYOK summaries. API keys stay strictly in `storage.local`, masked in UI, and never exported.
- **Explicit Zero Data Collection**: Firefox manifest declares `data_collection_permissions: { required: ["none"] }`. Zero analytics, zero accounts, zero telemetry.
- **Closed Shadow DOM & Zero Unsafe Sinks**: The in-meeting pill is isolated inside a `mode: "closed"` shadow root (zero CSS leakage). Zero `eval()`, `new Function()`, `.innerHTML`, inline scripts, or external CDNs anywhere in the codebase.

---

## Build, Test & Package From Source

Requires **Node.js >= 22.0.0** (zero native binaries, zero runtime dependencies):

```bash
npm install
npm run check
```

Generated packages in `dist-extension/`:
- `dist-extension/mutejot-firefox-0.1.0.xpi` — Firefox `140.0+` (Desktop & Android `142.0+`)
- `dist-extension/mutejot-firefox-0.1.0-source.zip` — Self-contained AMO reviewer source bundle
- `dist-extension/mutejot-chromium-0.1.0.zip` — Chrome / Edge `120+`

### Load Unpacked Locally
- **Firefox 140+**: Open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** → select `dist-firefox/manifest.json`.
- **Microsoft Edge (1-Click Store Install)**: [Install from Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/eimgmdeokmoiabeelmekhhiggelpglom)
- **Chrome / Edge 120+ (Load Unpacked)**: Open `chrome://extensions` → enable **Developer mode** → **Load unpacked** → select `dist-chromium/`.

---

## License & Maintainer

- **License**: [MIT License](LICENSE) © 2026 [showhoo](https://github.com/showhoo)

<p>
  <a href="https://isot.si/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://isot.si/assets/brand/badge-maintained-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="https://isot.si/assets/brand/badge-maintained-light.svg">
      <img alt="Powered by isot.si" src="https://isot.si/assets/brand/badge-maintained-dark.svg" height="28">
    </picture>
  </a>
</p>
