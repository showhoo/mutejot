import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSampleMeetingBundle } from "../src/core/transcript-parser.js";
import { exportInteractiveHtml } from "../src/export/html-exporter.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findLocalChromiumBinary(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

class MinimalCdpSession {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (val: any) => void; reject: (err: Error) => void }
  >();
  readonly runtimeExceptions: string[] = [];
  readonly consoleErrors: string[] = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    this.ws.addEventListener("message", (ev) => {
      const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
      let msg: any;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          entry.resolve(msg.result);
        }
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        const details = msg.params?.exceptionDetails;
        this.runtimeExceptions.push(
          details?.exception?.description || details?.text || "Runtime exception",
        );
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const text = (msg.params.args ?? [])
          .map((a: any) => a?.value ?? a?.description ?? "")
          .join(" ");
        this.consoleErrors.push(text);
      } else if (msg.method === "Log.entryAdded" && msg.params?.entry?.level === "error") {
        this.consoleErrors.push(String(msg.params.entry.text || "Log error"));
      }
    });
  }

  static async connect(wsUrl: string): Promise<MinimalCdpSession> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP WebSocket connect timeout")), 8000);
      ws.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      ws.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(new Error("CDP WebSocket connection error"));
        },
        { once: true },
      );
    });
    return new MinimalCdpSession(ws);
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`CDP timeout waiting for ${method}`));
        }
      }, 25_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate<T = any>(expression: string, awaitPromise = true): Promise<T> {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise,
      returnByValue: true,
    });
    if (res?.exceptionDetails) {
      throw new Error(
        `Browser evaluate threw: ${
          res.exceptionDetails.exception?.description || res.exceptionDetails.text
        }`,
      );
    }
    return res?.result?.value as T;
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function fetchJson(url: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => {
        try {
          resolve(JSON.parse(body));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("error", reject);
    req.setTimeout(2500, () => {
      req.destroy(new Error("HTTP JSON poll timeout"));
    });
  });
}

async function terminateProcessTree(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null) return;
  const exitPromise = new Promise<void>((resolve) => {
    proc.once("exit", () => resolve());
  });

  if (process.platform === "win32" && typeof proc.pid === "number") {
    try {
      execFileSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
    } catch {
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }
  } else {
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
  }

  await Promise.race([exitPromise, sleep(3000)]);
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
};

test("Live Headless Chrome CDP E2E: Google Meet caption observer (Closed Shadow DOM + MutationObserver) and Hub Vault UI + IndexedDB with zero runtime exceptions", async (t) => {
  const chromeBin = findLocalChromiumBinary();
  if (!chromeBin) {
    t.skip("No local Chromium/Edge binary available on host");
    return;
  }

  const root = process.cwd();
  const distChromiumDir = path.join(root, "dist-chromium");
  const observerBundlePath = path.join(distChromiumDir, "caption-observer.js");
  if (!fs.existsSync(observerBundlePath)) {
    execFileSync(process.execPath, [path.join(root, "scripts", "build-extension.mjs")], {
      cwd: root,
      stdio: "inherit",
    });
  }
  const observerJs = fs.readFileSync(observerBundlePath, "utf8");

  // Put temporary Chrome profile strictly in E:\agent\Temp\mutejot-e2e (or OS tmpdir) & delete cleanly in finally
  const workspaceParent = path.resolve(root, "..", "..");
  const e2eTempRoot = fs.existsSync(workspaceParent)
    ? path.join(workspaceParent, "Temp", "mutejot-e2e")
    : path.join(os.tmpdir(), "mutejot-e2e");
  const chromeProfileDir = path.join(e2eTempRoot, "chrome-profile");

  const meetFixtureHtml = `<!DOCTYPE html>
<html lang="en" data-mutejot-sim-platform="google-meet">
<head>
  <meta charset="utf-8">
  <title>Q3 Architecture Sync - Google Meet</title>
  <link rel="icon" href="data:,">
</head>
<body>
  <main>
    <div id="meet-captions" role="region" aria-label="Captions">
      <div class="nMcdL" id="cap-1">
        <div class="NWpY1d">Maya Lin</div>
        <div class="ygicle">We decided to ship v0.1.0</div>
      </div>
    </div>
  </main>
</body>
</html>`;

  const exportedXssDemo = createSampleMeetingBundle("en");
  exportedXssDemo.utterances[0]!.speaker = `Maya </script><img src=x onerror="window.__mjXss=1">`;
  exportedXssDemo.utterances[0]!.text = `Hello </script><img src=x onerror="window.__mjXss=1"> launch checklist`;
  const exportedHtmlDoc = exportInteractiveHtml({
    meeting: exportedXssDemo.meeting,
    utterances: exportedXssDemo.utterances,
    summary: {
      id: "sum_e2e",
      meetingId: exportedXssDemo.meeting.id,
      provider: "offline",
      templateId: "executive",
      markdown: "## Summary\n- **Key**: check *italics* & `code`",
      createdAt: Date.now(),
    },
  });

  let server: http.Server | null = null;
  let chromeProc: ChildProcess | null = null;
  let cdp: MinimalCdpSession | null = null;

  fs.rmSync(e2eTempRoot, { recursive: true, force: true });
  fs.mkdirSync(chromeProfileDir, { recursive: true });

  try {
    server = http.createServer((req, res) => {
      const reqUrl = (req.url || "/").split("?")[0]!;
      if (reqUrl === "/meet-fixture") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
        res.end(meetFixtureHtml);
        return;
      }
      if (reqUrl === "/exported-html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
        res.end(exportedHtmlDoc);
        return;
      }
      if (reqUrl.startsWith("/ext/")) {
        const rel = reqUrl.slice("/ext/".length);
        const full = path.resolve(distChromiumDir, rel);
        if (full.startsWith(distChromiumDir) && fs.existsSync(full) && fs.statSync(full).isFile()) {
          const extName = path.extname(full).toLowerCase();
          res.writeHead(200, {
            "Content-Type": MIME_BY_EXT[extName] ?? "application/octet-stream",
            Connection: "close",
          });
          res.end(fs.readFileSync(full));
          return;
        }
      }
      res.writeHead(204, { Connection: "close" });
      res.end();
    });

    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(0, "127.0.0.1", () => resolve());
    });

    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    let stderrLog = "";
    let resolveWsPort: ((port: number) => void) | null = null;
    const wsPortPromise = new Promise<number>((resolve, reject) => {
      resolveWsPort = resolve;
      setTimeout(
        () => reject(new Error(`Timed out waiting for Chrome DevTools port. Stderr: ${stderrLog}`)),
        20_000,
      );
    });

    chromeProc = spawn(
      chromeBin,
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-features=NetworkServiceSandbox,OptimizationHints,MediaRouter,Translate",
        "--remote-debugging-port=0",
        `--user-data-dir=${chromeProfileDir}`,
        "--window-size=1280,800",
        "--no-proxy-server",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--disable-default-apps",
        "--mute-audio",
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );

    chromeProc.stderr?.setEncoding("utf8");
    chromeProc.stderr?.on("data", (chunk: string) => {
      stderrLog += chunk;
      const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderrLog);
      if (m && resolveWsPort) {
        const port = Number.parseInt(m[1]!, 10);
        const done = resolveWsPort;
        resolveWsPort = null;
        done(port);
      }
    });

    const debugPort = await wsPortPromise;

    let pageWsUrl = "";
    for (let attempt = 0; attempt < 40; attempt++) {
      try {
        const targets = await fetchJson(`http://127.0.0.1:${debugPort}/json/list`);
        const match = Array.isArray(targets)
          ? targets.find(
              (item: any) => item.type === "page" && typeof item.webSocketDebuggerUrl === "string",
            )
          : null;
        if (match) {
          pageWsUrl = match.webSocketDebuggerUrl;
          break;
        }
      } catch {
        // retry
      }
      await sleep(100);
    }
    assert.ok(pageWsUrl, "Failed to discover page target WebSocket URL");

    cdp = await MinimalCdpSession.connect(pageWsUrl);
    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");
    await cdp.send("Page.enable");

    // ------------------------------------------------------------------------
    // PART A: Simulated Google Meet DOM + real built dist-chromium/caption-observer.js
    // ------------------------------------------------------------------------
    await cdp.send("Page.navigate", { url: `${baseUrl}/meet-fixture` });
    for (let i = 0; i < 60; i++) {
      const ready = await cdp.evaluate<boolean>(
        'document.readyState === "complete" && Boolean(document.getElementById("meet-captions"))',
        false,
      );
      if (ready) break;
      await sleep(60);
    }

    await cdp.evaluate(
      `(() => {
        window.__mjSent = [];
        window.chrome = {
          runtime: {
            onMessage: { addListener() {}, removeListener() {} },
            sendMessage(msg) {
              window.__mjSent.push(msg);
              return Promise.resolve({
                ok: true,
                state: {
                  tabId: 1,
                  meetingId: "mtg_e2e",
                  platform: "google-meet",
                  title: "Q3 Architecture Sync",
                  status: "live",
                  captionsDetected: true,
                  utteranceCount: window.__mjSent.filter((m) => m.type === "MUTEJOT_CAPTION_EVENT").length,
                  speakerCount: 2,
                  startedAt: Date.now(),
                  hudVisible: true
                }
              });
            }
          }
        };
      })()`,
      false,
    );

    // Execute the REAL built caption-observer.js IIFE inside Blink
    await cdp.evaluate(observerJs, false);

    // Mutate Google Meet caption DOM with a rolling update + second speaker
    const observerResult = await cdp.evaluate<any>(
      `(async () => {
        const host = document.getElementById("mutejot-hud-host");
        const isClosedShadow = Boolean(host) && host.shadowRoot === null;

        // Mutate rolling caption text & append second speaker
        const firstText = document.querySelector("#cap-1 .ygicle");
        firstText.textContent = "We decided to ship v0.1.0 on Thursday.";

        const region = document.getElementById("meet-captions");
        const second = document.createElement("div");
        second.className = "nMcdL";
        second.id = "cap-2";
        const spk = document.createElement("div");
        spk.className = "NWpY1d";
        spk.textContent = "David Park";
        const txt = document.createElement("div");
        txt.className = "ygicle";
        txt.textContent = "I will publish the release notes by Friday.";
        second.appendChild(spk);
        second.appendChild(txt);
        region.appendChild(second);

        await new Promise((r) => setTimeout(r, 250));
        const capEvents = window.__mjSent.filter((m) => m.type === "MUTEJOT_CAPTION_EVENT");
        return {
          hostExists: Boolean(host),
          isClosedShadow,
          helloSent: window.__mjSent.some((m) => m.type === "MUTEJOT_SESSION_HELLO"),
          captionEventCount: capEvents.length,
          latestCaptions: capEvents[capEvents.length - 1]?.captions ?? [],
          title: capEvents[capEvents.length - 1]?.title ?? ""
        };
      })()`,
      true,
    );

    assert.equal(observerResult.hostExists, true, "Floating HUD host must be mounted");
    assert.equal(
      observerResult.isClosedShadow,
      true,
      "Floating HUD MUST use Closed Shadow DOM (host.shadowRoot === null)",
    );
    assert.equal(observerResult.helloSent, true);
    assert.ok(observerResult.captionEventCount >= 1);
    assert.equal(observerResult.title, "Q3 Architecture Sync");
    assert.equal(observerResult.latestCaptions.length, 2);
    assert.equal(observerResult.latestCaptions[0].speaker, "Maya Lin");
    assert.equal(observerResult.latestCaptions[1].speaker, "David Park");

    // ------------------------------------------------------------------------
    // PART B: Live dist-chromium/hub.html + hub.js + real IndexedDB mutejot_db + <dialog> + Theme + UX flows
    // ------------------------------------------------------------------------
    const hubMockScript = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        try { localStorage.setItem("mutejot_lang_v1", "en"); } catch {}
        window.__mjBroadcastListeners = [];
        window.chrome = {
          runtime: {
            onMessage: {
              addListener(fn) { window.__mjBroadcastListeners.push(fn); },
              removeListener() {}
            },
            sendMessage() { return Promise.resolve({ ok: true }); }
          }
        };
      `,
    });
    await cdp.send("Page.navigate", { url: `${baseUrl}/ext/hub.html` });
    let hubReady = false;
    for (let i = 0; i < 200; i++) {
      hubReady = await cdp.evaluate<boolean>(
        'document.readyState === "complete" && document.documentElement.dataset.mutejotReady === "1"',
        false,
      );
      if (hubReady) break;
      await sleep(75);
    }
    assert.equal(hubReady, true, "Hub page must finish bootstrap (mutejotReady=1)");
    await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: hubMockScript.identifier });

    const hubCheck = await cdp.evaluate<any>(
      `(async () => {
        // 0. Fresh-install empty state (0 meetings): disabled controls + 3 welcome CTAs
        const emptyUttSearchDisabled = document.getElementById("hub-utt-search").disabled;
        const emptySumModeDisabled = document.getElementById("sum-mode").disabled;
        const emptyDeleteDisabled = document.getElementById("hub-btn-delete").disabled;
        const emptyWelcomeCtas = document.querySelectorAll("#hub-transcript-list .empty-state-actions button").length;

        // 0b. Whitespace-only note fails cleanly with .field-error; 1-char CJK note ("好") succeeds & auto-creates meeting!
        const noteText = document.getElementById("hub-note-text");
        noteText.value = "   ";
        noteText.dispatchEvent(new Event("input", { bubbles: true }));
        document.getElementById("hub-note-submit").click();
        const whitespaceErrorDisplay = getComputedStyle(document.getElementById("hub-note-error")).display;

        noteText.value = "好";
        noteText.dispatchEvent(new Event("input", { bubbles: true }));
        document.getElementById("hub-note-submit").click();
        for (let i = 0; i < 40; i++) {
          if (document.querySelectorAll("#hub-transcript-list .utterance-card").length === 1) break;
          await new Promise((r) => setTimeout(r, 60));
        }
        const oneCharCjkSaved = document.querySelector("#hub-transcript-list .utterance-text")?.textContent === "好";

        // 1. Click Load Demo -> persists real meeting into IndexedDB mutejot_db & renders summary + Copy Summary bar
        document.getElementById("hub-btn-demo").click();
        for (let i = 0; i < 40; i++) {
          if (document.querySelectorAll("#hub-transcript-list .utterance-card").length >= 6) break;
          await new Promise((r) => setTimeout(r, 75));
        }

        const uttCards = document.querySelectorAll("#hub-transcript-list .utterance-card").length;
        const speakerBars = document.querySelectorAll("#hub-speaker-stats .speaker-bar-row").length;
        const summaryHeadings = document.querySelectorAll("#hub-summary-output .md-heading").length;
        const copySummaryVisible = !document.getElementById("hub-summary-header").hidden;

        // 1b. Filter feedback + filter preserved across MUTEJOT_BROADCAST_UPDATE + 1-click Clear filters
        const uttSearch = document.getElementById("hub-utt-search");
        uttSearch.value = "Ollama";
        uttSearch.dispatchEvent(new Event("input", { bubbles: true }));
        for (const fn of window.__mjBroadcastListeners || []) {
          fn({ type: "MUTEJOT_BROADCAST_UPDATE", reason: "caption" });
        }
        await new Promise((r) => setTimeout(r, 120));
        const searchPreservedAfterBroadcast = uttSearch.value === "Ollama";
        const filterStatusVisible = !document.getElementById("hub-filter-status").hidden;
        const filteredOllamaCount = document.querySelectorAll("#hub-transcript-list .utterance-card").length;

        uttSearch.value = "zzz_definitely_no_match";
        uttSearch.dispatchEvent(new Event("input", { bubbles: true }));
        const zeroMatchClearBtn = document.querySelector("#hub-transcript-list .empty-state-actions button");
        const hasZeroMatchClearBtn = Boolean(zeroMatchClearBtn);
        if (zeroMatchClearBtn) zeroMatchClearBtn.click();
        const afterClearCount = document.querySelectorAll("#hub-transcript-list .utterance-card").length;

        // 1c. Inline Edit line (survives live broadcast!) + Delete line + Batch Rename Speaker
        const firstCard = document.querySelector("#hub-transcript-list .utterance-card");
        const editBtn = firstCard.querySelector('button[data-action="edit"]');
        editBtn.click();
        const editTextarea = document.querySelector("#hub-transcript-list .utt-edit-box textarea");
        editTextarea.value = "Morning everyone! Updated inline note check.";
        for (const fn of window.__mjBroadcastListeners || []) {
          fn({ type: "MUTEJOT_BROADCAST_UPDATE", reason: "caption" });
        }
        await new Promise((r) => setTimeout(r, 100));
        const editBoxSurvivedBroadcast =
          document.querySelector("#hub-transcript-list .utt-edit-box textarea")?.value ===
          "Morning everyone! Updated inline note check.";
        document.querySelector("#hub-transcript-list .utt-edit-actions .btn-primary").click();
        for (let i = 0; i < 40; i++) {
          if (
            document.querySelector("#hub-transcript-list .utterance-text")?.textContent ===
            "Morning everyone! Updated inline note check."
          ) {
            break;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        const editedLineText = document.querySelector("#hub-transcript-list .utterance-text")?.textContent;

        // Batch rename Maya Lin (PM) -> Maya Lin (VP)
        document.querySelector("#hub-transcript-list .speaker-name-btn").click();
        const dlgRename = document.getElementById("dlg-rename-speaker");
        const renameDialogOpen = dlgRename.open;
        const renameInput = document.getElementById("rename-speaker-input");
        renameInput.value = "Maya Lin (VP)";
        renameInput.dispatchEvent(new Event("input", { bubbles: true }));
        document.getElementById("dlg-rename-save").click();
        for (let i = 0; i < 40; i++) {
          const renamedNow = [...document.querySelectorAll("#hub-transcript-list .speaker-name-btn")]
            .filter((b) => b.textContent === "Maya Lin (VP)").length;
          if (renamedNow >= 2) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        const renamedSpeakersCount = [...document.querySelectorAll("#hub-transcript-list .speaker-name-btn")]
          .filter((b) => b.textContent === "Maya Lin (VP)").length;

        // Delete last utterance line
        const countBeforeDelete = document.querySelectorAll("#hub-transcript-list .utterance-card").length;
        const delBtns = document.querySelectorAll('#hub-transcript-list button[data-action="delete"]');
        delBtns[delBtns.length - 1].click();
        for (let i = 0; i < 40; i++) {
          if (document.querySelectorAll("#hub-transcript-list .utterance-card").length === countBeforeDelete - 1) {
            break;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        const countAfterDelete = document.querySelectorAll("#hub-transcript-list .utterance-card").length;

        // Switch from Demo (startedAt = now-14m, index 1) to Manual Note (newest, index 0) and back to Demo -> persisted summary reloads!
        const beforeSwitchItems = document.querySelectorAll("#hub-meeting-list .meeting-item");
        if (beforeSwitchItems.length >= 2) {
          beforeSwitchItems[0].click();
          await new Promise((r) => setTimeout(r, 150));
          const afterFirstSwitch = document.querySelectorAll("#hub-meeting-list .meeting-item");
          afterFirstSwitch[1].click();
          await new Promise((r) => setTimeout(r, 150));
        }
        const summaryReloadedAfterSwitch =
          document.querySelectorAll("#hub-summary-output .md-heading").length >= 2;

        // 2. Test 3-state theme toggle (auto -> light -> dark -> auto)
        const themeBtn = document.getElementById("hub-btn-theme");
        themeBtn.click();
        const theme1 = document.documentElement.getAttribute("data-theme");
        const meta1 = document.querySelector('meta[name="color-scheme"]').getAttribute("content");
        themeBtn.click();
        const theme2 = document.documentElement.getAttribute("data-theme");
        const meta2 = document.querySelector('meta[name="color-scheme"]').getAttribute("content");
        themeBtn.click();
        const theme3 = document.documentElement.getAttribute("data-theme");

        // 3. Test BYOK mode hint + missing-config redirect (toast hidden, message inside modal) + URL normalization + validation + close
        const sumMode = document.getElementById("sum-mode");
        sumMode.value = "byok";
        sumMode.dispatchEvent(new Event("change", { bubbles: true }));
        const byokHintVisible = !document.getElementById("sum-byok-hint").hidden;
        document.getElementById("sum-generate").click();
        const dlg = document.getElementById("dlg-byok");
        const dialogOpen = dlg.open;
        const toastHiddenWhileDialogOpen = document.getElementById("hub-toast").hidden;
        const byokInlineNoticeVisible = !document.getElementById("byok-test-status").hidden;

        // Test bare-host normalization on blur ("  api.openai.com/v1/  " -> "https://api.openai.com/v1") & clears aria-invalid
        const baseInput = document.getElementById("byok-baseurl");
        const modelInput = document.getElementById("byok-model");
        baseInput.value = "  api.openai.com/v1/  ";
        baseInput.dispatchEvent(new Event("input", { bubbles: true }));
        baseInput.dispatchEvent(new Event("blur", { bubbles: true }));
        const normalizedUrlValue = baseInput.value;
        const normalizedUrlAriaInvalid = baseInput.getAttribute("aria-invalid");

        // Test insecure remote http:// URL sets aria-invalid="true" immediately on blur
        baseInput.value = "http://evil.example.com/v1";
        baseInput.dispatchEvent(new Event("input", { bubbles: true }));
        baseInput.dispatchEvent(new Event("blur", { bubbles: true }));
        const insecureHttpBlurAriaInvalid = baseInput.getAttribute("aria-invalid");

        // Test whitespace-only model name fails validation and keeps dialog open
        baseInput.value = "http://127.0.0.1:11434";
        baseInput.dispatchEvent(new Event("input", { bubbles: true }));
        baseInput.dispatchEvent(new Event("blur", { bubbles: true }));
        modelInput.value = "   ";
        modelInput.dispatchEvent(new Event("input", { bubbles: true }));
        document.getElementById("dlg-byok-save").click();
        const whitespaceModelBlocked = dlg.open && modelInput.getAttribute("aria-invalid") === "true";
        modelInput.value = "gpt-4o-mini";
        modelInput.dispatchEvent(new Event("input", { bubbles: true }));

        // Test invalid URL submit validation
        baseInput.value = "not-a-valid-url";
        baseInput.dispatchEvent(new Event("input", { bubbles: true }));
        document.getElementById("dlg-byok-save").click();
        const ariaInvalidAfterSubmit = baseInput.getAttribute("aria-invalid");
        const describedByAfterSubmit = baseInput.getAttribute("aria-describedby") || "";

        // Clear Key shows feedback INSIDE dialog (not behind backdrop!)
        document.getElementById("btn-clear-key").click();
        await new Promise((r) => setTimeout(r, 60));
        const clearKeyToastStillHidden = document.getElementById("hub-toast").hidden;

        document.getElementById("dlg-byok-cancel").click();
        await new Promise((r) => setTimeout(r, 30));
        const byokReturnValueAfterClose = dlg.returnValue;

        // 4. Verify hidden Stop button stays display:none when idle, and note form .field-error appears on empty submit
        const cancelBtnDisplay = getComputedStyle(document.getElementById("sum-cancel")).display;
        noteText.value = "";
        document.getElementById("hub-note-submit").click();
        const noteErrorDisplay = getComputedStyle(document.getElementById("hub-note-error")).display;

        // 5. Windowing regression check: seed a 260-line meeting into IndexedDB, verify initial 200-card page,
        //    then add a manual note via #hub-note-form and verify the newly appended line #261 is immediately visible!
        const seedId = "mtg_e2e_window_260";
        const seedStart = Date.now() + 60_000;
        await new Promise((resolve, reject) => {
          const openReq = indexedDB.open("mutejot_db", 1);
          openReq.onerror = () => reject(openReq.error);
          openReq.onsuccess = () => {
            const db = openReq.result;
            const tx = db.transaction(["meetings", "utterances"], "readwrite");
            tx.oncomplete = () => { db.close(); resolve(); };
            tx.onerror = () => { db.close(); reject(tx.error); };
            tx.objectStore("meetings").put({
              id: seedId,
              title: "Windowing 260-Line E2E",
              platform: "google-meet",
              url: "",
              startedAt: seedStart,
              endedAt: seedStart + 520_000,
              language: "en",
              participants: ["Alice", "Bob"],
              utteranceCount: 260,
              wordCount: 1560,
              tags: [],
              status: "ended"
            });
            const uStore = tx.objectStore("utterances");
            for (let i = 0; i < 260; i++) {
              uStore.put({
                id: "utt_w260_" + i,
                meetingId: seedId,
                speaker: i % 2 === 0 ? "Alice" : "Bob",
                text: "Windowed line number " + i + " for scroll verification.",
                timestampMs: seedStart + i * 2000,
                relativeSec: i * 2,
                tag: i === 255 ? "action" : "none",
                pinned: false
              });
            }
          };
        });
        for (const fn of window.__mjBroadcastListeners || []) {
          fn({ type: "MUTEJOT_BROADCAST_UPDATE", reason: "state" });
        }
        for (let i = 0; i < 40; i++) {
          const firstBtn = document.querySelector("#hub-meeting-list .meeting-item");
          if (firstBtn && firstBtn.textContent.includes("Windowing 260-Line E2E")) {
            firstBtn.click();
            break;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        for (let i = 0; i < 40; i++) {
          if (document.querySelector('#hub-transcript-list button[data-action="load-more"]')) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        const hubWindowInitialCards = document.querySelectorAll("#hub-transcript-list .utterance-card").length;
        const hubLoadMoreInitial = Boolean(document.querySelector('#hub-transcript-list button[data-action="load-more"]'));

        noteText.value = "Manual note #261 must be revealed";
        noteText.dispatchEvent(new Event("input", { bubbles: true }));
        document.getElementById("hub-note-submit").click();
        for (let i = 0; i < 40; i++) {
          if (document.querySelectorAll("#hub-transcript-list .utterance-card").length === 261) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        const hubCardsAfterManualNote = document.querySelectorAll("#hub-transcript-list .utterance-card").length;
        const hubLastCardText =
          document.querySelector("#hub-transcript-list .utterance-card:last-of-type .utterance-text")?.textContent || "";

        // Verify Hub isot.si official & privacy links in EN, then toggle to zh-CN and back to EN
        const hubHomeEl = document.getElementById("hub-link-home");
        const hubPrivacyEl = document.getElementById("hub-link-privacy");
        const hubEnHomeHref = hubHomeEl?.getAttribute("href");
        const hubEnPrivacyHref = hubPrivacyEl?.getAttribute("href");
        const hubEnPrivacyText = hubPrivacyEl?.textContent;
        const hubLinksSafeAttrs =
          hubHomeEl?.getAttribute("target") === "_blank" &&
          hubHomeEl?.getAttribute("rel") === "noopener noreferrer" &&
          hubPrivacyEl?.getAttribute("target") === "_blank" &&
          hubPrivacyEl?.getAttribute("rel") === "noopener noreferrer";
        document.getElementById("hub-btn-lang").click();
        await new Promise((r) => setTimeout(r, 40));
        const hubZhHomeHref = hubHomeEl?.getAttribute("href");
        const hubZhPrivacyHref = hubPrivacyEl?.getAttribute("href");
        const hubZhPrivacyText = hubPrivacyEl?.textContent;
        document.getElementById("hub-btn-lang").click();
        await new Promise((r) => setTimeout(r, 40));

        return {
          emptyUttSearchDisabled,
          emptySumModeDisabled,
          emptyDeleteDisabled,
          emptyWelcomeCtas,
          whitespaceErrorDisplay,
          oneCharCjkSaved,
          uttCards,
          speakerBars,
          summaryHeadings,
          copySummaryVisible,
          searchPreservedAfterBroadcast,
          filterStatusVisible,
          filteredOllamaCount,
          hasZeroMatchClearBtn,
          afterClearCount,
          editBoxSurvivedBroadcast,
          editedLineText,
          renameDialogOpen,
          renamedSpeakersCount,
          countBeforeDelete,
          countAfterDelete,
          summaryReloadedAfterSwitch,
          theme1,
          meta1,
          theme2,
          meta2,
          theme3,
          byokHintVisible,
          dialogOpen,
          toastHiddenWhileDialogOpen,
          byokInlineNoticeVisible,
          normalizedUrlValue,
          normalizedUrlAriaInvalid,
          insecureHttpBlurAriaInvalid,
          whitespaceModelBlocked,
          dialogClosedAfterCancel: !dlg.open,
          byokReturnValueAfterClose,
          ariaInvalidAfterSubmit,
          describedByAfterSubmit,
          clearKeyToastStillHidden,
          cancelBtnDisplay,
          noteErrorDisplay,
          hubWindowInitialCards,
          hubLoadMoreInitial,
          hubCardsAfterManualNote,
          hubLastCardText,
          hubEnHomeHref,
          hubEnPrivacyHref,
          hubEnPrivacyText,
          hubLinksSafeAttrs,
          hubZhHomeHref,
          hubZhPrivacyHref,
          hubZhPrivacyText
        };
      })()`,
      true,
    );

    assert.deepEqual(cdp.runtimeExceptions, [], "Expected zero browser Runtime exceptions");
    assert.deepEqual(cdp.consoleErrors, [], "Expected zero browser console/log errors");
    assert.equal(hubCheck.emptyUttSearchDisabled, true);
    assert.equal(hubCheck.emptySumModeDisabled, true);
    assert.equal(hubCheck.emptyDeleteDisabled, true);
    assert.equal(hubCheck.emptyWelcomeCtas, 3);
    assert.notEqual(hubCheck.whitespaceErrorDisplay, "none");
    assert.equal(hubCheck.oneCharCjkSaved, true);
    assert.ok(hubCheck.uttCards >= 6, `Expected >= 6 rendered demo utterances, got ${hubCheck.uttCards}`);
    assert.ok(hubCheck.speakerBars >= 3, `Expected >= 3 speaker share bars, got ${hubCheck.speakerBars}`);
    assert.ok(hubCheck.summaryHeadings >= 2, `Expected rendered safe Markdown summary headings`);
    assert.equal(hubCheck.copySummaryVisible, true);
    assert.equal(hubCheck.searchPreservedAfterBroadcast, true);
    assert.equal(hubCheck.filterStatusVisible, true);
    assert.ok(hubCheck.filteredOllamaCount >= 1 && hubCheck.filteredOllamaCount < hubCheck.uttCards);
    assert.equal(hubCheck.hasZeroMatchClearBtn, true);
    assert.equal(hubCheck.afterClearCount, hubCheck.uttCards);
    assert.equal(hubCheck.editBoxSurvivedBroadcast, true);
    assert.equal(hubCheck.editedLineText, "Morning everyone! Updated inline note check.");
    assert.equal(hubCheck.renameDialogOpen, true);
    assert.ok(hubCheck.renamedSpeakersCount >= 2);
    assert.equal(hubCheck.countAfterDelete, hubCheck.countBeforeDelete - 1);
    assert.equal(hubCheck.summaryReloadedAfterSwitch, true);
    assert.equal(hubCheck.theme1, "light");
    assert.equal(hubCheck.meta1, "light");
    assert.equal(hubCheck.theme2, "dark");
    assert.equal(hubCheck.meta2, "dark");
    assert.equal(hubCheck.theme3, null);
    assert.equal(hubCheck.byokHintVisible, true);
    assert.equal(hubCheck.dialogOpen, true);
    assert.equal(hubCheck.toastHiddenWhileDialogOpen, true);
    assert.equal(hubCheck.byokInlineNoticeVisible, true);
    assert.equal(hubCheck.normalizedUrlValue, "https://api.openai.com/v1");
    assert.equal(hubCheck.normalizedUrlAriaInvalid, "false");
    assert.equal(hubCheck.insecureHttpBlurAriaInvalid, "true");
    assert.equal(hubCheck.whitespaceModelBlocked, true);
    assert.equal(hubCheck.dialogClosedAfterCancel, true);
    assert.equal(hubCheck.byokReturnValueAfterClose, "");
    assert.equal(hubCheck.ariaInvalidAfterSubmit, "true");
    assert.match(hubCheck.describedByAfterSubmit, /err-byok-baseurl/);
    assert.equal(hubCheck.clearKeyToastStillHidden, true);
    assert.equal(hubCheck.cancelBtnDisplay, "none");
    assert.notEqual(hubCheck.noteErrorDisplay, "none");
    assert.equal(hubCheck.hubWindowInitialCards, 200);
    assert.equal(hubCheck.hubLoadMoreInitial, true);
    assert.equal(hubCheck.hubCardsAfterManualNote, 261);
    assert.equal(hubCheck.hubLastCardText, "Manual note #261 must be revealed");
    assert.equal(hubCheck.hubLinksSafeAttrs, true);
    assert.equal(hubCheck.hubEnHomeHref, "https://isot.si/mutejot/");
    assert.equal(hubCheck.hubEnPrivacyHref, "https://isot.si/mutejot/privacy/");
    assert.equal(hubCheck.hubEnPrivacyText, "Privacy");
    assert.equal(hubCheck.hubZhHomeHref, "https://isot.si/zh/mutejot/");
    assert.equal(hubCheck.hubZhPrivacyHref, "https://isot.si/zh/mutejot/privacy/");
    assert.equal(hubCheck.hubZhPrivacyText, "隐私");

    // ------------------------------------------------------------------------
    // PART B2: Popup Idle State & Sidebar Language-Synced Summary Drawer + Filter Clear
    // ------------------------------------------------------------------------
    await cdp.send("Page.navigate", { url: `${baseUrl}/ext/popup.html` });
    for (let i = 0; i < 60; i++) {
      const ready = await cdp.evaluate<boolean>(
        'document.readyState === "complete" && Boolean(document.getElementById("idle-guide"))',
        false,
      );
      if (ready) break;
      await sleep(60);
    }
    await sleep(150);
    const popupCheck = await cdp.evaluate<any>(
      `(async () => {
        const homeEl = document.getElementById("popup-link-home");
        const privEl = document.getElementById("popup-link-privacy");
        const enHome = homeEl?.getAttribute("href");
        const enPriv = privEl?.getAttribute("href");
        const enPrivTxt = privEl?.textContent;
        const safeAttrs =
          homeEl?.getAttribute("target") === "_blank" &&
          homeEl?.getAttribute("rel") === "noopener noreferrer" &&
          privEl?.getAttribute("target") === "_blank" &&
          privEl?.getAttribute("rel") === "noopener noreferrer";
        document.getElementById("btn-lang").click();
        await new Promise((r) => setTimeout(r, 40));
        const zhHome = homeEl?.getAttribute("href");
        const zhPriv = privEl?.getAttribute("href");
        const zhPrivTxt = privEl?.textContent;
        document.getElementById("btn-lang").click();
        await new Promise((r) => setTimeout(r, 40));
        return {
          idleGuideVisible: !document.getElementById("idle-guide").hidden,
          statsHiddenInIdle: document.getElementById("active-stats").hidden,
          pauseHiddenInIdle: document.getElementById("btn-toggle-capture").hidden,
          highlightHiddenInIdle: document.getElementById("btn-highlight").hidden,
          actionHiddenInIdle: document.getElementById("btn-action").hidden,
          quickDemoVisibleInIdle: !document.getElementById("btn-quick-demo").hidden,
          sidebarEnabled: !document.getElementById("btn-sidebar").disabled,
          recentItemsCount: document.querySelectorAll("#recent-list .meeting-item").length,
          enHome,
          enPriv,
          enPrivTxt,
          safeAttrs,
          zhHome,
          zhPriv,
          zhPrivTxt
        };
      })()`,
      true,
    );
    assert.equal(popupCheck.idleGuideVisible, true);
    assert.equal(popupCheck.statsHiddenInIdle, true);
    assert.equal(popupCheck.pauseHiddenInIdle, true);
    assert.equal(popupCheck.highlightHiddenInIdle, true);
    assert.equal(popupCheck.actionHiddenInIdle, true);
    assert.equal(popupCheck.quickDemoVisibleInIdle, true);
    assert.equal(popupCheck.sidebarEnabled, true);
    assert.ok(popupCheck.recentItemsCount >= 1);
    assert.equal(popupCheck.safeAttrs, true);
    assert.equal(popupCheck.enHome, "https://isot.si/mutejot/");
    assert.equal(popupCheck.enPriv, "https://isot.si/mutejot/privacy/");
    assert.equal(popupCheck.enPrivTxt, "Privacy");
    assert.equal(popupCheck.zhHome, "https://isot.si/zh/mutejot/");
    assert.equal(popupCheck.zhPriv, "https://isot.si/zh/mutejot/privacy/");
    assert.equal(popupCheck.zhPrivTxt, "隐私");

    await cdp.send("Page.navigate", { url: `${baseUrl}/ext/sidebar.html` });
    for (let i = 0; i < 60; i++) {
      const ready = await cdp.evaluate<boolean>(
        'document.readyState === "complete" && document.querySelectorAll("#sb-transcript .utterance-card").length >= 1',
        false,
      );
      if (ready) break;
      await sleep(60);
    }
    const sidebarCheck = await cdp.evaluate<any>(
      `(async () => {
        // 261-line seeded meeting is newest in IndexedDB -> Sidebar renders initial 150-line window + load-earlier
        const sbInitialCards = document.querySelectorAll("#sb-transcript .utterance-card").length;
        const loadEarlierBtn = document.querySelector('#sb-transcript button[data-action="load-earlier"]');
        const sbHasLoadEarlier = Boolean(loadEarlierBtn);
        const sbTranscript = document.getElementById("sb-transcript");
        sbTranscript.scrollTop = 0;
        const sbHeightBefore = sbTranscript.scrollHeight;
        if (loadEarlierBtn) loadEarlierBtn.click();
        const sbCardsAfterEarlier = document.querySelectorAll("#sb-transcript .utterance-card").length;
        const sbHeightAfter = sbTranscript.scrollHeight;
        const sbScrollTopAfterEarlier = sbTranscript.scrollTop;

        document.getElementById("sb-btn-summary").click();
        await new Promise((r) => setTimeout(r, 80));
        const enSummaryText = document.getElementById("sb-summary-body").textContent || "";
        const sbHomeEl = document.getElementById("sb-link-home");
        const sbPrivEl = document.getElementById("sb-link-privacy");
        const sbEnHome = sbHomeEl?.getAttribute("href");
        const sbEnPriv = sbPrivEl?.getAttribute("href");
        const sbEnPrivTxt = sbPrivEl?.textContent;
        const sbLinksSafeAttrs =
          sbHomeEl?.getAttribute("target") === "_blank" &&
          sbHomeEl?.getAttribute("rel") === "noopener noreferrer" &&
          sbPrivEl?.getAttribute("target") === "_blank" &&
          sbPrivEl?.getAttribute("rel") === "noopener noreferrer";

        // Switch language while summary drawer is open -> summary body & isot.si links MUST re-render in Chinese!
        document.getElementById("sb-btn-lang").click();
        await new Promise((r) => setTimeout(r, 80));
        const zhSummaryText = document.getElementById("sb-summary-body").textContent || "";
        const sbZhHome = sbHomeEl?.getAttribute("href");
        const sbZhPriv = sbPrivEl?.getAttribute("href");
        const sbZhPrivTxt = sbPrivEl?.textContent;

        // Search zero-match -> shows Clear filters CTA -> click restores lines (window reset to 150)
        const sbSearch = document.getElementById("sb-search");
        sbSearch.value = "zzz_missing_term";
        sbSearch.dispatchEvent(new Event("input", { bubbles: true }));
        const hasSbClearBtn = Boolean(document.querySelector("#sb-transcript .empty-state-actions button"));
        document.getElementById("sb-btn-clear-filters").click();
        const restoredCount = document.querySelectorAll("#sb-transcript .utterance-card").length;

        return {
          sbInitialCards,
          sbHasLoadEarlier,
          sbCardsAfterEarlier,
          sbHeightBefore,
          sbHeightAfter,
          sbScrollTopAfterEarlier,
          enSummaryText,
          zhSummaryText,
          sbLinksSafeAttrs,
          sbEnHome,
          sbEnPriv,
          sbEnPrivTxt,
          sbZhHome,
          sbZhPriv,
          sbZhPrivTxt,
          hasSbClearBtn,
          restoredCount
        };
      })()`,
      true,
    );
    assert.equal(sidebarCheck.sbInitialCards, 150);
    assert.equal(sidebarCheck.sbHasLoadEarlier, true);
    assert.equal(sidebarCheck.sbCardsAfterEarlier, 261);
    assert.ok(sidebarCheck.sbHeightAfter > sidebarCheck.sbHeightBefore);
    assert.ok(
      sidebarCheck.sbScrollTopAfterEarlier > 100,
      `Expected Sidebar load-earlier to preserve scroll anchor (scrollTop=${sidebarCheck.sbScrollTopAfterEarlier}, delta=${sidebarCheck.sbHeightAfter - sidebarCheck.sbHeightBefore})`,
    );
    assert.match(sidebarCheck.enSummaryText, /100% Offline Summary/);
    assert.match(sidebarCheck.zhSummaryText, /100% 本地离线纪要/);
    assert.equal(sidebarCheck.sbLinksSafeAttrs, true);
    assert.equal(sidebarCheck.sbEnHome, "https://isot.si/mutejot/");
    assert.equal(sidebarCheck.sbEnPriv, "https://isot.si/mutejot/privacy/");
    assert.equal(sidebarCheck.sbEnPrivTxt, "Privacy");
    assert.equal(sidebarCheck.sbZhHome, "https://isot.si/zh/mutejot/");
    assert.equal(sidebarCheck.sbZhPriv, "https://isot.si/zh/mutejot/privacy/");
    assert.equal(sidebarCheck.sbZhPrivTxt, "隐私");
    assert.equal(sidebarCheck.hasSbClearBtn, true);
    assert.equal(sidebarCheck.restoredCount, 150);

    // ------------------------------------------------------------------------
    // PART C: Live Exported Interactive HTML (Zero XSS + Interactive Search/Speaker/Tag/Theme Filters)
    // ------------------------------------------------------------------------
    await cdp.send("Page.navigate", { url: `${baseUrl}/exported-html` });
    for (let i = 0; i < 60; i++) {
      const ready = await cdp.evaluate<boolean>(
        'document.readyState === "complete" && Boolean(document.getElementById("mj-search"))',
        false,
      );
      if (ready) break;
      await sleep(60);
    }

    const htmlCheck = await cdp.evaluate<any>(
      `(() => {
        const total = document.querySelectorAll(".utt-card").length;
        const countVisible = () => [...document.querySelectorAll(".utt-card")].filter((c) => !c.hidden).length;

        // 1. Search filter
        const q = document.getElementById("mj-search");
        q.value = "ollama";
        q.dispatchEvent(new Event("input"));
        const afterSearch = countVisible();
        q.value = "";
        q.dispatchEvent(new Event("input"));

        // 2. Speaker filter
        const spk = document.getElementById("mj-speaker");
        spk.selectedIndex = 1;
        spk.dispatchEvent(new Event("change"));
        const afterSpeaker = countVisible();
        spk.value = "all";
        spk.dispatchEvent(new Event("change"));

        // 3. Tag filter
        const tg = document.getElementById("mj-tag");
        tg.value = "action";
        tg.dispatchEvent(new Event("change"));
        const afterTag = countVisible();

        // 4. Theme toggle
        document.getElementById("mj-theme").click();
        const themeAfterClick = document.documentElement.getAttribute("data-theme");

        return {
          xssTriggered: Boolean(window.__mjXss),
          total,
          afterSearch,
          afterSpeaker,
          afterTag,
          themeAfterClick
        };
      })()`,
      false,
    );

    assert.equal(htmlCheck.xssTriggered, false, "Exported HTML MUST NOT execute injected XSS");
    assert.ok(htmlCheck.total >= 6);
    assert.ok(htmlCheck.afterSearch >= 1 && htmlCheck.afterSearch < htmlCheck.total);
    assert.ok(htmlCheck.afterSpeaker >= 1 && htmlCheck.afterSpeaker < htmlCheck.total);
    assert.ok(htmlCheck.afterTag >= 2 && htmlCheck.afterTag < htmlCheck.total);
    assert.ok(htmlCheck.themeAfterClick === "dark" || htmlCheck.themeAfterClick === "light");

    assert.deepEqual(cdp.runtimeExceptions, [], "Expected zero browser Runtime exceptions");
    assert.deepEqual(cdp.consoleErrors, [], "Expected zero browser console/log errors");
  } finally {
    if (cdp) {
      cdp.close();
      cdp = null;
    }
    await terminateProcessTree(chromeProc);
    chromeProc = null;
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    fs.rmSync(e2eTempRoot, {
      recursive: true,
      force: true,
      maxRetries: 15,
      retryDelay: 150,
    });
    assert.equal(
      fs.existsSync(e2eTempRoot),
      false,
      `Temporary E2E profile directory MUST be completely deleted: ${e2eTempRoot}`,
    );
  }
});
