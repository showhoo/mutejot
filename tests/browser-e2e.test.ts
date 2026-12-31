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
    // PART B: Live dist-chromium/hub.html + hub.js + real IndexedDB mutejot_db + <dialog> + Theme
    // ------------------------------------------------------------------------
    await cdp.send("Page.navigate", { url: `${baseUrl}/ext/hub.html` });
    for (let i = 0; i < 80; i++) {
      const ready = await cdp.evaluate<boolean>(
        'document.readyState === "complete" && document.documentElement.dataset.mutejotReady === "1"',
        false,
      );
      if (ready) break;
      await sleep(75);
    }

    const hubCheck = await cdp.evaluate<any>(
      `(async () => {
        // 1. Click Load Demo -> persists real meeting into IndexedDB mutejot_db & renders summary
        document.getElementById("hub-btn-demo").click();
        for (let i = 0; i < 40; i++) {
          if (document.querySelectorAll("#hub-transcript-list .utterance-card").length >= 6) break;
          await new Promise((r) => setTimeout(r, 75));
        }

        const uttCards = document.querySelectorAll("#hub-transcript-list .utterance-card").length;
        const speakerBars = document.querySelectorAll("#hub-speaker-stats .speaker-bar-row").length;
        const summaryHeadings = document.querySelectorAll("#hub-summary-output .md-heading").length;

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

        // 3. Test native <dialog> BYOK modal open + invalid URL submit validation + close + returnValue reset
        document.getElementById("hub-btn-byok").click();
        const dlg = document.getElementById("dlg-byok");
        const dialogOpen = dlg.open;
        const baseInput = document.getElementById("byok-baseurl");
        baseInput.value = "not-a-valid-url";
        document.getElementById("dlg-byok-save").click();
        const ariaInvalidAfterSubmit = baseInput.getAttribute("aria-invalid");
        const describedByAfterSubmit = baseInput.getAttribute("aria-describedby") || "";
        document.getElementById("dlg-byok-cancel").click();
        await new Promise((r) => setTimeout(r, 30));
        const byokReturnValueAfterClose = dlg.returnValue;

        // 4. Verify hidden Stop button stays display:none when idle, and note form .field-error appears on invalid submit
        const cancelBtnDisplay = getComputedStyle(document.getElementById("sum-cancel")).display;
        document.getElementById("hub-note-submit").click();
        const noteErrorDisplay = getComputedStyle(document.getElementById("hub-note-error")).display;

        return {
          uttCards,
          speakerBars,
          summaryHeadings,
          theme1,
          meta1,
          theme2,
          meta2,
          theme3,
          dialogOpen,
          dialogClosedAfterCancel: !dlg.open,
          byokReturnValueAfterClose,
          ariaInvalidAfterSubmit,
          describedByAfterSubmit,
          cancelBtnDisplay,
          noteErrorDisplay
        };
      })()`,
      true,
    );

    assert.deepEqual(cdp.runtimeExceptions, [], "Expected zero browser Runtime exceptions");
    assert.deepEqual(cdp.consoleErrors, [], "Expected zero browser console/log errors");
    assert.ok(hubCheck.uttCards >= 6, `Expected >= 6 rendered demo utterances, got ${hubCheck.uttCards}`);
    assert.ok(hubCheck.speakerBars >= 3, `Expected >= 3 speaker share bars, got ${hubCheck.speakerBars}`);
    assert.ok(hubCheck.summaryHeadings >= 2, `Expected rendered safe Markdown summary headings`);
    assert.equal(hubCheck.theme1, "light");
    assert.equal(hubCheck.meta1, "light");
    assert.equal(hubCheck.theme2, "dark");
    assert.equal(hubCheck.meta2, "dark");
    assert.equal(hubCheck.theme3, null);
    assert.equal(hubCheck.dialogOpen, true);
    assert.equal(hubCheck.dialogClosedAfterCancel, true);
    assert.equal(hubCheck.byokReturnValueAfterClose, "");
    assert.equal(hubCheck.ariaInvalidAfterSubmit, "true");
    assert.match(hubCheck.describedByAfterSubmit, /err-byok-baseurl/);
    assert.equal(hubCheck.cancelBtnDisplay, "none");
    assert.notEqual(hubCheck.noteErrorDisplay, "none");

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
