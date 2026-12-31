# Mozilla AMO Reviewer Notes — MuteJot v0.1.0 (`mutejot@isot.si`)

Thank you for reviewing **MuteJot — No-Bot Local Meeting Notes**! This document provides exact unminified source build reproduction steps, a 30-second offline reviewer test checklist (no live video call required), our zero-telemetry privacy model, and every permission justification.

---

## 1. Reproducible Unminified Build From Source

Every emitted script inside `dist-firefox/` (`background.js`, `popup.js`, `sidebar.js`, `hub.js`, `caption-observer.js`) is bundled by `esbuild` with **`minify: false`** and **`keepNames: true`** so all code is 100% human-readable and maps cleanly back to `src/`.

### Environment Requirements
- **OS**: Linux, macOS, or Windows (x64 / arm64)
- **Node.js**: `>= 22.0.0` (LTS) and **npm `>= 10.0.0`**
- **Zero Native / Python / CLI Binaries**: Pure-Node SDF icon rendering (`scripts/generate-icons.mjs`) and deterministic PKZIP/XPI packaging (`scripts/build-extension.mjs`) use Node's built-in `node:zlib`. Zero runtime `dependencies`.

### Exact Reproduction Commands
Unpack `mutejot-firefox-0.1.0-source.zip` into an empty directory and run:

```bash
npm ci
npm run build
```

Or execute the full automated verification pipeline (strict TypeScript typecheck, build, all unit/security/Headless Chrome CDP E2E tests, AMO static compliance gate, and archive creation):

```bash
npm ci
npm run check
```

Generated artifacts in `dist-extension/`:
- `dist-extension/mutejot-firefox-0.1.0.xpi` (exact contents of `dist-firefox/`)
- `dist-extension/mutejot-firefox-0.1.0-source.zip` (clean source archive)

See `BUILD.md` for the full source-to-output mapping table.

---

## 2. 30-Second Functional Test Checklist (Works Offline!)

Reviewers do **not** need to join a live video call to verify the entire pipeline:

1. Install `mutejot-firefox-0.1.0.xpi` in Firefox 140+ (or Firefox for Android 142+).
2. Click the **MuteJot** toolbar icon to open `popup.html`, then click **Meeting Vault** (`hub.html`) or **Open Sidebar** (`sidebar.html`).
3. Inside **Meeting Vault** (`hub.html`), click **Load Demo** (or click **Import** and select any `.srt`, `.vtt`, `.txt`, or `.mutejot.json` file).
4. Test transcript search, speaker/tag filtering, 1-click tagging (`⭐`/`✅`/`📌`/`❓`), and adding a manual note line (note form validates with `:user-invalid` after interaction).
5. Click **Generate Summary** with the default **Offline Instant (Zero API)** engine across multiple templates (Executive Brief, Action Items, Follow-up Email, Bilingual) — zero network traffic occurs.
6. Test all 5 offline exporters via `<a download>` Blob URLs: **Copy MD**, **`.md`**, **Word (`.docx`)**, **`.srt`**, **`.vtt`**, **HTML / PDF**, and **`.json`** backup.
7. Optional live meeting test: open a Google Meet, Microsoft Teams Web, or Zoom Web tab and turn on native CC captions. Observe the isolated Closed Shadow DOM floating pill (`● Live`, speaker count, `⭐ Highlight`, `✅ Action`, `Pause`, `Meeting Vault`, `−` minimize) and real-time caption deduplication in the sidebar.
8. Optional BYOK AI test: click **AI Settings** in `hub.html` (opens native `<dialog>`), verify validation & masked local API key storage, and confirm `optional_host_permissions` is ONLY requested when clicking **Generate Summary** in **BYOK AI** mode.

---

## 3. Security, Privacy & AMO 2026 Compliance Architecture

- **Explicit Zero Data Collection**: Firefox manifest declares `data_collection_permissions: { required: ["none"] }`. Zero analytics, zero telemetry, zero remote config, zero developer servers.
- **Zero Dynamic Code or Unsafe DOM Sinks**: Zero `eval()`, zero `new Function()`, zero string timers, zero `.innerHTML` / `.outerHTML` / `insertAdjacentHTML` / `document.write`, zero inline `<script>` tags or HTML event handlers, and zero remote CDN links. All DOM nodes are constructed through `src/shared/dom-safe.ts` (`el()`, `clearChildren()`, `renderMarkdownToFragment()`).
- **Strict CSP**: `"extension_pages": "script-src 'self'; object-src 'self'"`.
- **Closed Shadow DOM Isolation**: `src/content/caption-observer.ts` renders the in-meeting floating pill inside a `mode: "closed"` shadow root so zero styles leak into or out of Google Meet, Teams, or Zoom.
- **Hardened `.mutejot.json` Importer**: Enforces 25 MB cap, 25,000 utterance cap, strict schema validation, URL token sanitization, and rejects `__proto__` / `constructor` / `prototype` prototype-pollution payloads.
- **Secret Hygiene**: BYOK API keys live strictly in `browser.storage.local`, are masked in the UI (`sk-••••••1234`), are never sent in URL query parameters (Gemini uses `x-goog-api-key` header), are scrubbed from error text, and are never included in `.mutejot.json` exports.

---

## 4. Permission Justifications

- `storage` & `unlimitedStorage`: Stores active capture state, user theme/language/optional BYOK settings, and local meeting transcripts & summaries inside IndexedDB (`mutejot_db`) without hitting the 5 MB quota.
- `tabs`: Identifies the active meeting tab to sync HUD pill state, stops capture cleanly when a meeting tab closes (`tabs.onRemoved`), and opens the Meeting Vault tab (`hub.html`).
- **NO `downloads` permission**: All 5 offline exports download cleanly via local Blob URL `<a download>` elements.
- `host_permissions` (strictly scoped — NO `<all_urls>`):
  - `https://meet.google.com/*`
  - `https://teams.microsoft.com/*`
  - `https://teams.live.com/*`
  - `https://*.zoom.us/*`
  - `https://app.zoom.us/*`
  Used exclusively to run `caption-observer.js` (`MutationObserver`) on supported browser meeting pages to read live captions locally without adding a bot.
- `optional_host_permissions` (`https://api.openai.com/*`, `https://api.anthropic.com/*`, `https://generativelanguage.googleapis.com/*`, `http://127.0.0.1/*`, `http://localhost/*`, `https://*/*`):
  **Never granted at install time.** Requested dynamically on explicit user click via `permissions.request({ origins: [singleOrigin] })` ONLY if the user opts into BYOK AI summaries (including custom OpenAI-compatible endpoints or local Ollama). Default offline summaries use zero host permissions.
