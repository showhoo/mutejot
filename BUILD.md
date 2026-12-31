# Building MuteJot From Source (Mozilla AMO Reviewer Guide)

This document provides exact, deterministic commands to reproduce the Firefox (`dist-firefox/` and `mutejot-firefox-0.1.0.xpi`) and Chromium (`dist-chromium/` and `mutejot-chromium-0.1.0.zip`) Manifest V3 packages from `mutejot-firefox-0.1.0-source.zip`.

## 1. Environment Requirements

- **Operating System**: Linux, macOS, or Windows (x64 / arm64)
- **Node.js**: `>= 22.0.0` (verified with Node `v22.x` LTS)
- **npm**: `>= 10.0.0` (bundled with Node.js 22)
- **Native / System Binaries**: **None required.** PNG icon generation (`scripts/generate-icons.mjs`) and `.xpi` / `.zip` archive creation (`scripts/build-extension.mjs`) use Node's built-in `node:zlib` with zero native C++ add-ons and zero external CLI dependencies (`zip` or `python` are not required).
- **Runtime npm Dependencies**: **Zero** (`dependencies` is omitted; only `typescript`, `esbuild`, and `@types/node` are used at build/test time).

## 2. Step-by-Step Build Reproduction

Unpack `mutejot-firefox-0.1.0-source.zip` into a clean directory and run:

```bash
# 1. Install build-only devDependencies (TypeScript + esbuild)
npm install

# 2. (Optional) Regenerate 16/32/48/128 PNG icons from pure-Node SDF renderer
npm run icons:gen

# 3. Build unminified extension bundles, run AMO 2026 static gate, and package .xpi/.zip
npm run build

# 4. Run full typecheck + automated unit/security/E2E test suite (node --test)
npm test
```

Or run the entire verification pipeline in one command:

```bash
npm run check
```

## 3. Build Architecture & Output Mapping

`scripts/build-extension.mjs` bundles TypeScript sources with **`minify: false`** and **`keepNames: true`** so every emitted JavaScript file in `dist-firefox/` is 100% human-readable and maps cleanly back to `src/`:

| Source Entrypoint | Emitted File in `dist-firefox/` | Format | Purpose |
|---|---|---|---|
| `extension/manifest.base.json` | `manifest.json` | JSON | Injects `gecko` (`mutejot@isot.si`, `strict_min_version: "140.0"`, `data_collection_permissions: { required: ["none"] }`), `gecko_android` (`142.0`), `background.scripts`, and `sidebar_action` |
| `src/background/background.ts` | `background.js` | ESM (`minify: false`) | MV3 Event Page coordinator, caption merger bridge, toolbar badge, and shortcut handler |
| `src/content/caption-observer.ts` | `caption-observer.js` | IIFE (`minify: false`) | Multi-platform Meet/Teams/Zoom live caption observer & Closed Shadow DOM floating pill |
| `src/ui/popup.ts` | `popup.js` | ESM (`minify: false`) | Toolbar action popup UI & synchronous sidebar trigger |
| `src/ui/sidebar.ts` | `sidebar.js` | ESM (`minify: false`) | Live scrolling caption sidebar UI & instant offline summary preview |
| `src/ui/hub.ts` | `hub.js` | ESM (`minify: false`) | Local Meeting Vault, transcript importer, offline/BYOK summary studio, and 5 exporters |

Generated packages in `dist-extension/`:

- `dist-extension/mutejot-firefox-0.1.0.xpi` — Exact contents of `dist-firefox/`
- `dist-extension/mutejot-firefox-0.1.0-source.zip` — Clean source tree for AMO review
- `dist-extension/mutejot-chromium-0.1.0.zip` — Exact contents of `dist-chromium/`
