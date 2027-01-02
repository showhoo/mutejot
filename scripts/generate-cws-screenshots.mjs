#!/usr/bin/env node
/**
 * Deterministic 1280x800 Chrome Web Store Screenshot Generator for MuteJot.
 *
 * Outputs purified CWS-only screenshots into `assets/cws-screenshots/`
 * (leaves `assets/store-screenshots/` intact for Firefox AMO / Edge).
 * Uses local Chrome/Edge CDP `Emulation.setDeviceMetricsOverride` + `Page.captureScreenshot`
 * with temp profile strictly inside `E:\agent\Temp\mutejot-cws` (cleaned in `finally`).
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const outDir = path.join(root, "assets", "cws-screenshots");
const iconDataUrl =
  "data:image/png;base64," +
  fs.readFileSync(path.join(root, "extension", "icons", "icon-128.png")).toString("base64");

const TEMP_ROOT =
  process.platform === "win32" && fs.existsSync("E:\\agent")
    ? "E:\\agent\\Temp\\mutejot-cws"
    : path.join(os.tmpdir(), "mutejot-cws");

function findLocalChromiumBinary() {
  const candidates = [
    process.env.CHROME_BIN,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error("No local Chrome/Edge binary found for CWS screenshot rendering.");
}

const SHARED_CSS = `
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body {
  width: 1280px;
  height: 800px;
  overflow: hidden;
  background:
    radial-gradient(900px 520px at 8% 0%, rgba(16, 185, 129, 0.14), transparent 60%),
    radial-gradient(760px 460px at 96% 96%, rgba(14, 165, 233, 0.12), transparent 62%),
    linear-gradient(155deg, #070d19 0%, #0a1222 52%, #080f1d 100%);
  color: #e2e8f0;
  font-family: "Segoe UI", system-ui, -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif;
  -webkit-font-smoothing: antialiased;
}
.canvas {
  width: 1280px;
  height: 800px;
  padding: 34px 44px 28px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 20px;
}
.top-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 20px;
}
.brand-row {
  display: flex;
  align-items: center;
  gap: 18px;
  min-width: 0;
}
.app-icon-wrap {
  width: 60px;
  height: 60px;
  border-radius: 16px;
  background: rgba(15, 23, 42, 0.92);
  border: 1px solid rgba(52, 211, 153, 0.28);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45), 0 0 24px rgba(16, 185, 129, 0.14);
  display: flex;
  align-items: center;
  justify-content: center;
  flex: none;
}
.app-icon-wrap img {
  width: 46px;
  height: 46px;
  border-radius: 10px;
}
.eyebrow {
  font-family: "Cascadia Mono", "Consolas", ui-monospace, monospace;
  font-size: 11.5px;
  letter-spacing: 0.12em;
  font-weight: 700;
  text-transform: uppercase;
  margin-bottom: 4px;
}
.eyebrow-green { color: #34d399; }
.eyebrow-blue { color: #38bdf8; }
.eyebrow-amber { color: #fbbf24; }
h1 {
  font-size: 32px;
  font-weight: 800;
  letter-spacing: -0.025em;
  color: #f8fafc;
  line-height: 1.15;
}
.subtitle {
  margin-top: 5px;
  font-size: 14.5px;
  color: #94a3b8;
  line-height: 1.35;
}
.header-pill {
  flex: none;
  padding: 10px 18px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.78);
  border: 1px solid rgba(148, 163, 184, 0.24);
  font-family: "Cascadia Mono", "Consolas", ui-monospace, monospace;
  font-size: 13px;
  font-weight: 600;
  color: #e2e8f0;
  white-space: nowrap;
}
.main-area {
  flex: 1;
  min-height: 0;
  display: flex;
  gap: 22px;
}
.panel {
  background: rgba(13, 21, 38, 0.88);
  border: 1px solid rgba(148, 163, 184, 0.18);
  border-radius: 16px;
  box-shadow: 0 18px 42px rgba(0, 0, 0, 0.36);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.panel-bar {
  height: 44px;
  padding: 0 16px;
  border-bottom: 1px solid rgba(148, 163, 184, 0.14);
  display: flex;
  align-items: center;
  justify-content: space-between;
  background: rgba(15, 23, 42, 0.72);
  flex: none;
}
.dots {
  display: flex;
  gap: 7px;
  align-items: center;
}
.dot { width: 10px; height: 10px; border-radius: 50%; }
.dot-r { background: #ef4444; }
.dot-y { background: #f59e0b; }
.dot-g { background: #10b981; }
.mono {
  font-family: "Cascadia Mono", "Consolas", ui-monospace, monospace;
}
.chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 11px;
  border-radius: 999px;
  font-family: "Cascadia Mono", "Consolas", ui-monospace, monospace;
  font-size: 11px;
  font-weight: 700;
  white-space: nowrap;
}
.chip-green {
  background: rgba(16, 185, 129, 0.14);
  border: 1px solid rgba(52, 211, 153, 0.38);
  color: #34d399;
}
.chip-blue {
  background: rgba(14, 165, 233, 0.14);
  border: 1px solid rgba(56, 189, 248, 0.38);
  color: #38bdf8;
}
.chip-amber {
  background: rgba(245, 158, 11, 0.15);
  border: 1px solid rgba(251, 191, 36, 0.4);
  color: #fbbf24;
}
.chip-red {
  background: rgba(244, 63, 94, 0.14);
  border: 1px solid rgba(251, 113, 133, 0.38);
  color: #fb7185;
}
.chip-slate {
  background: rgba(30, 41, 59, 0.8);
  border: 1px solid rgba(148, 163, 184, 0.24);
  color: #cbd5e1;
}
.footer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex: none;
}
.footer-pills {
  display: flex;
  align-items: center;
  gap: 12px;
}
.footer-pill {
  padding: 7px 15px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.78);
  border: 1px solid rgba(148, 163, 184, 0.22);
  font-family: "Cascadia Mono", "Consolas", ui-monospace, monospace;
  font-size: 12px;
  color: #cbd5e1;
  white-space: nowrap;
}
.footer-url {
  font-family: "Cascadia Mono", "Consolas", ui-monospace, monospace;
  font-size: 13px;
  color: #94a3b8;
  white-space: nowrap;
}
`;

function wrapPage(title, bodyHtml, extraCss = "") {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${title}</title>
<style>${SHARED_CSS}\n${extraCss}</style>
</head>
<body>${bodyHtml}</body>
</html>`;
}

const SHOT_1_HTML = wrapPage(
  "MuteJot CWS 01",
  `<div class="canvas">
    <div class="top-header">
      <div class="brand-row">
        <div class="app-icon-wrap"><img src="${iconDataUrl}" alt="MuteJot"></div>
        <div>
          <div class="eyebrow eyebrow-green">NO-BOT LIVE CAPTION CAPTURE &middot; MEET &middot; TEAMS &middot; ZOOM</div>
          <h1>Save Live Meeting Captions With Zero Bots in the Room</h1>
          <div class="subtitle">Quietly capture live closed captions from Google Meet, Microsoft Teams, and Zoom Web &mdash; auto-grouped by speaker on your device.</div>
        </div>
      </div>
      <div class="header-pill">No Bot &middot; 100% Local</div>
    </div>

    <div class="main-area">
      <div class="panel" style="flex: 1.08;">
        <div class="panel-bar">
          <div class="dots"><span class="dot dot-r"></span><span class="dot dot-y"></span><span class="dot dot-g"></span></div>
          <div class="mono" style="font-size:12.5px;color:#94a3b8;">meet.google.com/q4-launch-sync</div>
          <span class="chip chip-green">0 Bots Joined</span>
        </div>
        <div class="meet-body">
          <div class="tiles">
            <div class="tile tile-speaking">
              <span class="chip chip-green" style="align-self:flex-start;">Speaking</span>
              <div class="avatar avatar-green">AC</div>
              <div class="tile-name">Alex Chen &middot; Product Lead</div>
            </div>
            <div class="tile">
              <span class="chip chip-slate" style="align-self:flex-start;">3 Participants</span>
              <div class="avatar avatar-blue">ML</div>
              <div class="tile-name">Maya Lin &middot; Engineering</div>
            </div>
          </div>

          <div class="cc-box">
            <div class="cc-head">
              <span class="mono" style="font-size:12px;font-weight:700;color:#34d399;">Alex Chen &middot; CC Live</span>
              <span class="mono" style="font-size:11.5px;color:#64748b;">00:14:22</span>
            </div>
            <div class="cc-text">"Let's finalize the Q4 launch checklist by Friday 5 PM, and Maya will share the updated load-test results tomorrow morning."</div>
          </div>

          <div class="floating-pill">
            <div class="pill-left">
              <img src="${iconDataUrl}" alt="" style="width:20px;height:20px;border-radius:5px;">
              <span class="live-dot"></span>
              <span class="mono" style="font-size:12px;font-weight:700;color:#34d399;">LIVE &middot; 3 Speakers &middot; 42 Lines</span>
            </div>
            <div class="pill-actions">
              <span class="pill-btn pill-btn-amber">&#9733; Highlight</span>
              <span class="pill-btn pill-btn-green">&#10003; Action</span>
              <span class="pill-btn pill-btn-slate">Side Panel</span>
            </div>
          </div>
        </div>
      </div>

      <div class="panel" style="flex: 0.96;">
        <div class="panel-bar">
          <div style="display:flex;align-items:center;gap:9px;">
            <img src="${iconDataUrl}" alt="" style="width:20px;height:20px;border-radius:5px;">
            <span style="font-size:13.5px;font-weight:700;color:#f1f5f9;">MuteJot Live Side Panel</span>
          </div>
          <span class="chip chip-green">Auto-Deduplicated</span>
        </div>
        <div class="sb-body">
          <div class="sb-search-row">
            <div class="sb-search">Search captions or filter by tag...</div>
            <div class="sb-sum-btn">Summarize</div>
          </div>

          <div class="cap-list">
            <div class="cap-card cap-decision">
              <div class="cap-head">
                <div><span class="cap-spk">Maya Lin</span> <span class="mono cap-time">00:08:15</span></div>
                <span class="chip chip-blue">DECISION</span>
              </div>
              <div class="cap-msg">Agreed to keep offline summary mode as the default so meetings stay private with zero cloud uploads.</div>
            </div>

            <div class="cap-card cap-action">
              <div class="cap-head">
                <div><span class="cap-spk">Alex Chen</span> <span class="mono cap-time">00:14:22</span></div>
                <span class="chip chip-green">ACTION ITEM</span>
              </div>
              <div class="cap-msg">Finalize Q4 launch checklist by Friday 5 PM; Maya will share updated load-test results tomorrow morning.</div>
            </div>

            <div class="cap-card cap-highlight">
              <div class="cap-head">
                <div><span class="cap-spk">Elena Park</span> <span class="mono cap-time">00:16:04</span></div>
                <span class="chip chip-amber">&#9733; HIGHLIGHT</span>
              </div>
              <div class="cap-msg">Client onboarding walkthrough is confirmed for next Tuesday &mdash; let's export the Word recap right after this call.</div>
            </div>
          </div>

          <div class="share-box">
            <div class="share-head">
              <span class="mono" style="font-size:11px;letter-spacing:0.08em;color:#94a3b8;font-weight:700;">LIVE SPEAKER TALK SHARE</span>
              <span class="mono" style="font-size:11px;color:#94a3b8;">18M 40S</span>
            </div>
            <div class="share-row">
              <span class="share-name">Alex Chen</span>
              <div class="bar-track"><div class="bar-fill" style="width:46%;background:#34d399;"></div></div>
              <span class="mono share-pct" style="color:#34d399;">46%</span>
            </div>
            <div class="share-row">
              <span class="share-name">Maya Lin</span>
              <div class="bar-track"><div class="bar-fill" style="width:34%;background:#38bdf8;"></div></div>
              <span class="mono share-pct" style="color:#38bdf8;">34%</span>
            </div>
            <div class="share-row">
              <span class="share-name">Elena Park</span>
              <div class="bar-track"><div class="bar-fill" style="width:20%;background:#fbbf24;"></div></div>
              <span class="mono share-pct" style="color:#fbbf24;">20%</span>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div class="footer-bar">
      <div class="footer-pills">
        <span class="footer-pill">Google Meet &middot; Teams Web &middot; Zoom Web</span>
        <span class="footer-pill">Non-Intrusive Floating Pill</span>
        <span class="footer-pill">Alt+Shift+H Instant Highlight</span>
      </div>
      <div class="footer-url">https://isot.si/mutejot/</div>
    </div>
  </div>`,
  `
  .meet-body { flex: 1; padding: 16px; display: flex; flex-direction: column; gap: 14px; min-height: 0; }
  .tiles { flex: 1; display: grid; grid-template-columns: 1fr 1fr; gap: 14px; min-height: 0; }
  .tile {
    background: rgba(19, 29, 51, 0.85);
    border: 1px solid rgba(148, 163, 184, 0.18);
    border-radius: 14px;
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .tile-speaking {
    border-color: rgba(52, 211, 153, 0.52);
    box-shadow: inset 0 0 28px rgba(16, 185, 129, 0.08);
  }
  .avatar {
    width: 66px;
    height: 66px;
    border-radius: 50%;
    margin: 0 auto;
    display: flex;
    align-items: center;
    justify-content: center;
    font-weight: 800;
    font-size: 21px;
  }
  .avatar-green { background: rgba(16, 185, 129, 0.16); border: 2px solid #34d399; color: #34d399; }
  .avatar-blue { background: rgba(14, 165, 233, 0.16); border: 2px solid #38bdf8; color: #38bdf8; }
  .tile-name { font-size: 13px; color: #cbd5e1; font-weight: 600; }
  .cc-box {
    background: rgba(9, 15, 29, 0.92);
    border: 1px solid rgba(148, 163, 184, 0.2);
    border-radius: 12px;
    padding: 12px 15px;
  }
  .cc-head { display: flex; justify-content: space-between; margin-bottom: 6px; }
  .cc-text { font-size: 14px; line-height: 1.48; color: #f1f5f9; }
  .floating-pill {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 9px 14px;
    border-radius: 999px;
    background: rgba(9, 20, 34, 0.96);
    border: 1px solid rgba(52, 211, 153, 0.45);
    box-shadow: 0 0 22px rgba(16, 185, 129, 0.16);
  }
  .pill-left { display: flex; align-items: center; gap: 8px; }
  .live-dot { width: 8px; height: 8px; border-radius: 50%; background: #34d399; box-shadow: 0 0 8px #34d399; }
  .pill-actions { display: flex; gap: 7px; }
  .pill-btn {
    padding: 5px 11px;
    border-radius: 999px;
    font-size: 11.5px;
    font-weight: 700;
  }
  .pill-btn-amber { background: rgba(245, 158, 11, 0.16); border: 1px solid rgba(251, 191, 36, 0.45); color: #fbbf24; }
  .pill-btn-green { background: rgba(16, 185, 129, 0.16); border: 1px solid rgba(52, 211, 153, 0.45); color: #34d399; }
  .pill-btn-slate { background: rgba(30, 41, 59, 0.9); border: 1px solid rgba(148, 163, 184, 0.25); color: #e2e8f0; }
  .sb-body { flex: 1; padding: 14px 16px; display: flex; flex-direction: column; gap: 12px; min-height: 0; }
  .sb-search-row { display: flex; gap: 10px; }
  .sb-search {
    flex: 1;
    height: 36px;
    padding: 0 13px;
    border-radius: 10px;
    background: rgba(9, 15, 29, 0.9);
    border: 1px solid rgba(148, 163, 184, 0.22);
    color: #64748b;
    font-size: 13px;
    display: flex;
    align-items: center;
  }
  .sb-sum-btn {
    height: 36px;
    padding: 0 16px;
    border-radius: 10px;
    background: #10b981;
    color: #052e22;
    font-weight: 800;
    font-size: 13px;
    display: flex;
    align-items: center;
  }
  .cap-list { flex: 1; display: flex; flex-direction: column; gap: 11px; }
  .cap-card {
    padding: 12px 14px;
    border-radius: 11px;
    background: rgba(18, 28, 49, 0.86);
    border: 1px solid rgba(148, 163, 184, 0.18);
    border-left-width: 3.5px;
  }
  .cap-decision { border-left-color: #38bdf8; background: rgba(14, 165, 233, 0.06); }
  .cap-action { border-left-color: #34d399; background: rgba(16, 185, 129, 0.06); }
  .cap-highlight { border-left-color: #fbbf24; background: rgba(245, 158, 11, 0.06); }
  .cap-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; }
  .cap-spk { font-size: 13.5px; font-weight: 700; color: #f8fafc; }
  .cap-time { font-size: 11.5px; color: #64748b; margin-left: 6px; }
  .cap-msg { font-size: 13px; line-height: 1.44; color: #cbd5e1; }
  .share-box {
    background: rgba(9, 15, 29, 0.9);
    border: 1px solid rgba(148, 163, 184, 0.18);
    border-radius: 12px;
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .share-head { display: flex; justify-content: space-between; margin-bottom: 2px; }
  .share-row { display: grid; grid-template-columns: 88px 1fr 40px; align-items: center; gap: 10px; font-size: 12.5px; }
  .share-name { color: #cbd5e1; font-weight: 600; }
  .bar-track { height: 7px; border-radius: 999px; background: rgba(30, 41, 59, 0.95); overflow: hidden; }
  .bar-fill { height: 100%; border-radius: 999px; }
  .share-pct { text-align: right; font-size: 12px; font-weight: 700; }
  `,
);

const SHOT_2_HTML = wrapPage(
  "MuteJot CWS 02",
  `<div class="canvas">
    <div class="top-header">
      <div class="brand-row">
        <div class="app-icon-wrap"><img src="${iconDataUrl}" alt="MuteJot"></div>
        <div>
          <div class="eyebrow eyebrow-blue">INSTANT OFFLINE SUMMARY + OPTIONAL BYOK AI &amp; OLLAMA</div>
          <h1>Turn Raw Transcripts Into Clear Action Items &amp; Recaps</h1>
          <div class="subtitle">Extract decisions and action items offline with no API key &mdash; or connect your own OpenAI, Claude, Gemini, or local Ollama directly.</div>
        </div>
      </div>
      <div class="header-pill">0 Proxy Servers &middot; Keys Local</div>
    </div>

    <div class="main-area">
      <div class="panel" style="flex: 1.32;">
        <div class="panel-bar">
          <div class="mono" style="font-size:13.5px;font-weight:700;color:#f1f5f9;">Meeting Summary &mdash; Q4 Product Launch Sync</div>
          <span class="chip chip-green">Offline Local Engine &middot; 0 ms Net</span>
        </div>
        <div class="sum-body">
          <div class="sum-sec sec-green">
            <div class="sec-head">
              <span class="mono sec-title" style="color:#34d399;">ACTION ITEMS &amp; OWNERS (3)</span>
              <span class="chip chip-green">AUTO-EXTRACTED</span>
            </div>
            <ul class="item-list">
              <li><span class="box">&#9744;</span> <strong>Alex Chen</strong> &mdash; Finalize Q4 launch checklist <span class="due-g">(by Friday 5 PM)</span></li>
              <li><span class="box">&#9744;</span> <strong>Maya Lin</strong> &mdash; Share updated load-test results table <span class="due-b">(tomorrow morning)</span></li>
              <li><span class="box">&#9744;</span> <strong>Elena Park</strong> &mdash; Send client onboarding agenda &amp; Word recap <span class="due-a">(before Tuesday)</span></li>
            </ul>
          </div>

          <div class="sum-sec sec-blue">
            <div class="sec-head">
              <span class="mono sec-title" style="color:#38bdf8;">KEY DECISIONS (2)</span>
              <span class="mono" style="font-size:11px;font-weight:700;color:#94a3b8;">PINNED</span>
            </div>
            <ol class="dec-list">
              <li>Keep built-in 100% offline summaries enabled by default (no API key, no network required).</li>
              <li>Restrict active capture strictly to Google Meet, Microsoft Teams, and Zoom Web tabs.</li>
            </ol>
          </div>

          <div class="sum-sec sec-slate">
            <div class="sec-head">
              <span class="mono sec-title" style="color:#cbd5e1;">OPEN QUESTIONS &amp; KEY TOPICS</span>
              <span class="chip chip-amber">1 QUESTION</span>
            </div>
            <div style="font-size:13.5px;color:#cbd5e1;margin-bottom:12px;">&bull; Should we include the Bilingual EN/ZH recap alongside the Follow-Up Email draft?</div>
            <div class="topic-row">
              <span class="topic-pill">#q4-launch</span>
              <span class="topic-pill">#offline-summary</span>
              <span class="topic-pill">#action-items</span>
              <span class="topic-pill">#ollama-byok</span>
              <span class="topic-pill">#bilingual</span>
            </div>
          </div>
        </div>
      </div>

      <div style="flex: 0.92; display: flex; flex-direction: column; gap: 18px; min-height: 0;">
        <div class="panel" style="flex: 1.25;">
          <div class="panel-bar">
            <div class="mono" style="font-size:13px;font-weight:700;color:#f1f5f9;">5 Summary Providers (Direct Only)</div>
            <span class="chip chip-blue">Opt-In BYOK</span>
          </div>
          <div class="prov-list">
            <div class="prov-card prov-active">
              <div>
                <div class="prov-name">Built-in Offline Local</div>
                <div class="prov-sub">Default &middot; 0 network &middot; 0 API key</div>
              </div>
              <span class="chip chip-green">ACTIVE</span>
            </div>
            <div class="prov-card">
              <div>
                <div class="prov-name">Local Ollama (127.0.0.1:11434)</div>
                <div class="prov-sub">On-device LLM &middot; 100% private</div>
              </div>
              <span class="chip chip-blue">LOCAL</span>
            </div>
            <div class="prov-card">
              <div>
                <div class="prov-name">OpenAI / DeepSeek / Groq</div>
                <div class="prov-sub">Custom OpenAI-compatible base URL</div>
              </div>
              <span class="chip chip-slate">BYOK</span>
            </div>
            <div class="prov-card">
              <div>
                <div class="prov-name">Anthropic Claude &amp; Google Gemini</div>
                <div class="prov-sub">Direct browser call &middot; key masked</div>
              </div>
              <span class="chip chip-slate">BYOK</span>
            </div>
          </div>
        </div>

        <div class="panel" style="flex: 0.85;">
          <div class="panel-bar">
            <div class="mono" style="font-size:13px;font-weight:700;color:#f1f5f9;">6 Built-In Prompt Templates</div>
            <span class="chip chip-slate">EN / 中文</span>
          </div>
          <div class="tpl-grid">
            <div class="tpl-card">Executive Recap</div>
            <div class="tpl-card">Action Items &amp; Owners</div>
            <div class="tpl-card">Sales Discovery</div>
            <div class="tpl-card">Engineering Standup</div>
            <div class="tpl-card">Bilingual EN &harr; ZH</div>
            <div class="tpl-card">Follow-Up Email</div>
          </div>
        </div>
      </div>
    </div>

    <div class="footer-bar">
      <div class="footer-pills">
        <span class="footer-pill">6 Built-In Templates</span>
        <span class="footer-pill">On-Demand Single-Host Access</span>
        <span class="footer-pill">SRT / VTT / TXT Offline Import</span>
      </div>
      <div class="footer-url">https://isot.si/mutejot/</div>
    </div>
  </div>`,
  `
  .sum-body { flex: 1; padding: 18px; display: flex; flex-direction: column; gap: 15px; }
  .sum-sec {
    padding: 15px 17px;
    border-radius: 12px;
    background: rgba(16, 25, 45, 0.88);
    border: 1px solid rgba(148, 163, 184, 0.18);
    border-left-width: 3.5px;
  }
  .sec-green { border-left-color: #34d399; background: rgba(16, 185, 129, 0.06); }
  .sec-blue { border-left-color: #38bdf8; background: rgba(14, 165, 233, 0.06); }
  .sec-slate { border-left-color: #64748b; }
  .sec-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; }
  .sec-title { font-size: 12px; font-weight: 700; letter-spacing: 0.06em; }
  .item-list { list-style: none; display: flex; flex-direction: column; gap: 9px; font-size: 13.5px; color: #e2e8f0; }
  .item-list .box { color: #94a3b8; margin-right: 4px; }
  .due-g { color: #34d399; font-family: "Cascadia Mono", "Consolas", ui-monospace, monospace; font-size: 12.5px; }
  .due-b { color: #38bdf8; font-family: "Cascadia Mono", "Consolas", ui-monospace, monospace; font-size: 12.5px; }
  .due-a { color: #fbbf24; font-family: "Cascadia Mono", "Consolas", ui-monospace, monospace; font-size: 12.5px; }
  .dec-list { padding-left: 18px; display: flex; flex-direction: column; gap: 7px; font-size: 13.5px; color: #cbd5e1; line-height: 1.45; }
  .topic-row { display: flex; flex-wrap: wrap; gap: 8px; }
  .topic-pill {
    padding: 4px 11px;
    border-radius: 999px;
    background: rgba(14, 165, 233, 0.12);
    border: 1px solid rgba(56, 189, 248, 0.34);
    color: #7dd3fc;
    font-family: "Cascadia Mono", "Consolas", ui-monospace, monospace;
    font-size: 11.5px;
  }
  .prov-list { flex: 1; padding: 13px 15px; display: flex; flex-direction: column; gap: 10px; justify-content: space-between; }
  .prov-card {
    padding: 11px 14px;
    border-radius: 10px;
    background: rgba(17, 27, 48, 0.9);
    border: 1px solid rgba(148, 163, 184, 0.18);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .prov-active {
    border-color: rgba(52, 211, 153, 0.48);
    border-left-width: 3.5px;
    background: rgba(16, 185, 129, 0.09);
  }
  .prov-name { font-size: 13.5px; font-weight: 700; color: #f8fafc; }
  .prov-sub { font-size: 11.5px; color: #94a3b8; margin-top: 2px; }
  .tpl-grid {
    flex: 1;
    padding: 13px 15px;
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px;
    align-content: center;
  }
  .tpl-card {
    padding: 10px 13px;
    border-radius: 9px;
    background: rgba(17, 27, 48, 0.85);
    border: 1px solid rgba(148, 163, 184, 0.2);
    font-size: 12.5px;
    font-weight: 600;
    color: #e2e8f0;
  }
  `,
);

const SHOT_3_HTML = wrapPage(
  "MuteJot CWS 03",
  `<div class="canvas">
    <div class="top-header">
      <div class="brand-row">
        <div class="app-icon-wrap"><img src="${iconDataUrl}" alt="MuteJot"></div>
        <div>
          <div class="eyebrow eyebrow-amber">5 OFFLINE EXPORTERS &amp; PRIVATE LOCAL MEETING VAULT</div>
          <h1>Export Word .docx, Markdown, Subtitles &amp; Print PDF</h1>
          <div class="subtitle">Archive unlimited meetings locally with full-text search and export to 5 clean formats &mdash; free, offline, and watermark-free.</div>
        </div>
      </div>
      <div class="header-pill">100% Local &middot; Zero Tracking</div>
    </div>

    <div class="exp-grid">
      <div class="panel exp-card">
        <div class="panel-bar">
          <span class="mono card-title">1. Native Word (.docx)</span>
          <span class="chip chip-blue">DOCX</span>
        </div>
        <div class="card-body">
          <p class="card-desc">Formatted Microsoft Word document with executive summary, speaker talk-share table, and timestamped transcript.</p>
          <div class="tag-row"><span class="mini-tag">Word &middot; WPS</span><span class="mini-tag">Clean Tables</span></div>
          <div class="file-bar mono" style="color:#38bdf8;">q4-launch-sync.docx</div>
        </div>
      </div>

      <div class="panel exp-card">
        <div class="panel-bar">
          <span class="mono card-title">2. Markdown + Copy</span>
          <span class="chip chip-green">.md</span>
        </div>
        <div class="card-body">
          <p class="card-desc">Clean metadata header, speaker timestamps, and - [ ] action checkboxes with 1-click Copy for Notion &amp; Obsidian.</p>
          <div class="tag-row"><span class="mini-tag">Obsidian</span><span class="mini-tag">Notion &middot; Git</span></div>
          <div class="file-bar mono" style="color:#34d399;">q4-launch-sync.md + Copy MD</div>
        </div>
      </div>

      <div class="panel exp-card">
        <div class="panel-bar">
          <span class="mono card-title">3. Subtitles (.srt / .vtt)</span>
          <span class="chip chip-amber">WebVTT</span>
        </div>
        <div class="card-body">
          <p class="card-desc">Standard SubRip (.srt) and WebVTT (.vtt) subtitle tracks with exact relative timecodes and speaker labels&mdash;also re-importable.</p>
          <div class="tag-row"><span class="mini-tag">HH:MM:SS,mmm</span><span class="mini-tag">Import Ready</span></div>
          <div class="file-bar mono" style="color:#fbbf24;">q4-launch-sync.srt / .vtt</div>
        </div>
      </div>

      <div class="panel exp-card">
        <div class="panel-bar">
          <span class="mono card-title">4. Interactive HTML / PDF</span>
          <span class="chip chip-red">A4 Print</span>
        </div>
        <div class="card-body">
          <p class="card-desc">Single self-contained HTML report with built-in keyword search, speaker filter, highlight filter, dark mode, and A4 print layout.</p>
          <div class="tag-row"><span class="mini-tag">100% Offline</span><span class="mini-tag">A4 Print Ready</span></div>
          <div class="file-bar mono" style="color:#fb7185;">q4-launch-sync.html (offline)</div>
        </div>
      </div>

      <div class="panel exp-card exp-wide">
        <div class="panel-bar">
          <span class="mono card-title">5. Private Local Vault &amp; Portable JSON Backup</span>
          <span class="chip chip-green">Privacy Verified</span>
        </div>
        <div class="wide-body">
          <div class="wide-left">
            <p class="card-desc">Archive unlimited meetings locally in your browser with instant full-text search, speaker filtering, and portable <span class="mono" style="color:#38bdf8;">.mutejot.json</span> backups:</p>
            <div class="tag-row" style="flex-wrap:wrap;gap:9px;margin-top:4px;">
              <span class="chip chip-green">No Account Needed</span>
              <span class="chip chip-green">Meeting Sites Only</span>
              <span class="chip chip-blue">API Keys Never Exported</span>
              <span class="chip chip-slate">Delete Anytime</span>
            </div>
          </div>
          <div class="try-box">
            <div class="mono" style="font-size:11.5px;color:#94a3b8;font-weight:700;letter-spacing:0.06em;">TRY OFFLINE IN 5 SECONDS</div>
            <div style="font-size:13.5px;line-height:1.5;color:#e2e8f0;margin-top:8px;">Open Meeting Vault &rarr; Load Demo or import any .srt / .vtt / .txt transcript.</div>
            <div class="mono" style="font-size:12.5px;color:#34d399;margin-top:12px;font-weight:700;">0 bytes sent to cloud &middot; Ever.</div>
          </div>
        </div>
      </div>
    </div>

    <div class="footer-bar">
      <div class="footer-pills">
        <span class="footer-pill">Private Local Vault</span>
        <span class="footer-pill">5 Free Offline Exports</span>
        <span class="footer-pill">Open Source (MIT)</span>
      </div>
      <div class="footer-url">https://isot.si/mutejot/</div>
    </div>
  </div>`,
  `
  .exp-grid {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    grid-template-rows: 1fr 1fr;
    gap: 18px;
  }
  .exp-wide { grid-column: span 2; }
  .card-title { font-size: 13.5px; font-weight: 700; color: #f8fafc; }
  .card-body {
    flex: 1;
    padding: 16px 18px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    gap: 12px;
  }
  .card-desc { font-size: 13.5px; line-height: 1.5; color: #cbd5e1; }
  .tag-row { display: flex; gap: 8px; align-items: center; }
  .mini-tag {
    padding: 4px 10px;
    border-radius: 999px;
    background: rgba(30, 41, 59, 0.85);
    border: 1px solid rgba(148, 163, 184, 0.24);
    font-family: "Cascadia Mono", "Consolas", ui-monospace, monospace;
    font-size: 11px;
    color: #cbd5e1;
  }
  .file-bar {
    padding: 10px 14px;
    border-radius: 10px;
    background: rgba(8, 14, 27, 0.92);
    border: 1px solid rgba(148, 163, 184, 0.2);
    font-size: 12.5px;
    font-weight: 600;
  }
  .wide-body {
    flex: 1;
    padding: 18px;
    display: grid;
    grid-template-columns: 1.35fr 0.9fr;
    gap: 18px;
    align-items: stretch;
  }
  .wide-left { display: flex; flex-direction: column; justify-content: center; gap: 12px; }
  .try-box {
    background: rgba(8, 14, 27, 0.92);
    border: 1px solid rgba(148, 163, 184, 0.2);
    border-radius: 12px;
    padding: 16px 18px;
    display: flex;
    flex-direction: column;
    justify-content: center;
  }
  `,
);

const PAGES = [
  { file: "01-silent-meeting-captions-and-live-sidebar.png", html: SHOT_1_HTML },
  { file: "02-offline-and-byok-ai-meeting-summaries.png", html: SHOT_2_HTML },
  { file: "03-five-offline-exporters-and-privacy-vault.png", html: SHOT_3_HTML },
];

class MiniCdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (typeof msg.id === "number") {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
    });
  }
  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("CDP connect timeout")), 8000);
      ws.addEventListener("open", () => { clearTimeout(t); resolve(); }, { once: true });
      ws.addEventListener("error", () => { clearTimeout(t); reject(new Error("CDP error")); }, { once: true });
    });
    return new MiniCdp(ws);
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP timeout: ${method}`));
      }, 20000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch {} }
}

async function renderAll() {
  const chromeBin = findLocalChromiumBinary();
  fs.mkdirSync(outDir, { recursive: true });
  const profileDir = path.join(TEMP_ROOT, "chrome-profile");
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true });
  fs.mkdirSync(profileDir, { recursive: true });

  const server = http.createServer((req, res) => {
    const idx = Number((req.url || "/0").replace(/^\//, ""));
    const page = PAGES[idx];
    if (!page) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(page.html);
  });

  let proc = null;
  let cdp = null;
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;

    proc = spawn(
      chromeBin,
      [
        "--headless=new",
        "--no-sandbox",
        "--remote-debugging-port=0",
        `--user-data-dir=${profileDir}`,
        "--window-size=1280,800",
        "--no-proxy-server",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-gpu",
        "--hide-scrollbars",
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );

    const debugPort = await new Promise((resolve, reject) => {
      let stderr = "";
      const timer = setTimeout(() => reject(new Error(`Chrome startup timeout: ${stderr}`)), 15000);
      proc.stderr.setEncoding("utf8");
      proc.stderr.on("data", (chunk) => {
        stderr += chunk;
        const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderr);
        if (m) { clearTimeout(timer); resolve(Number(m[1])); }
      });
    });

    let pageWs = "";
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        const list = await res.json();
        const t = list.find((x) => x.type === "page" && x.webSocketDebuggerUrl);
        if (t) { pageWs = t.webSocketDebuggerUrl; break; }
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!pageWs) throw new Error("Failed to locate Chrome page target");

    cdp = await MiniCdp.connect(pageWs);
    await cdp.send("Page.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });

    for (let i = 0; i < PAGES.length; i++) {
      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/${i}` });
      await new Promise((r) => setTimeout(r, 350));
      const { data } = await cdp.send("Page.captureScreenshot", {
        format: "png",
        clip: { x: 0, y: 0, width: 1280, height: 800, scale: 1 },
      });
      const buf = Buffer.from(data, "base64");
      const w = buf.readUInt32BE(16);
      const h = buf.readUInt32BE(20);
      if (w !== 1280 || h !== 800) {
        throw new Error(`Unexpected screenshot dimensions for ${PAGES[i].file}: ${w}x${h}`);
      }
      const dest = path.join(outDir, PAGES[i].file);
      fs.writeFileSync(dest, buf);
      console.log(`Rendered ${dest} (${w}x${h}, ${buf.length} bytes)`);
    }
  } finally {
    cdp?.close();
    if (proc && proc.exitCode === null) {
      if (process.platform === "win32" && typeof proc.pid === "number") {
        try { execFileSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
      } else {
        try { proc.kill("SIGKILL"); } catch {}
      }
    }
    await new Promise((resolve) => server.close(resolve));
    for (let i = 0; i < 6; i++) {
      try {
        fs.rmSync(TEMP_ROOT, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
  }
}

await renderAll();
