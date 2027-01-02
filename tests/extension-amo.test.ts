import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { decodeUtf8, readZipEntries } from "../src/export/zip-writer.js";

const root = process.cwd();
const extDir = path.join(root, "extension");
const distFirefox = path.join(root, "dist-firefox");
const distChromium = path.join(root, "dist-chromium");
const distExt = path.join(root, "dist-extension");

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

test("Firefox MV3 manifest meets Mozilla AMO 2026 strict requirements & minimal permissions", () => {
  const manifestPath = path.join(distFirefox, "manifest.json");
  assert.ok(fs.existsSync(manifestPath), "dist-firefox/manifest.json must exist");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.browser_specific_settings?.gecko?.id, "mutejot@isot.si");
  assert.equal(manifest.browser_specific_settings?.gecko?.strict_min_version, "140.0");
  assert.equal(manifest.browser_specific_settings?.gecko_android?.strict_min_version, "142.0");
  assert.deepEqual(
    manifest.browser_specific_settings?.gecko?.data_collection_permissions?.required,
    ["none"],
  );
  assert.deepEqual(manifest.background, {
    scripts: ["background.js"],
    type: "module",
  });
  assert.equal(manifest.sidebar_action?.default_panel, "sidebar.html");
  assert.equal(manifest.side_panel, undefined);

  // Minimal permissions: NO downloads, NO sidePanel on Firefox, NO <all_urls> in host_permissions
  assert.deepEqual(manifest.permissions, ["storage", "unlimitedStorage", "tabs"]);
  assert.ok(!manifest.permissions.includes("downloads"));
  assert.ok(!manifest.host_permissions.includes("<all_urls>"));
  assert.ok(!manifest.host_permissions.includes("https://*/*"));
  assert.ok(manifest.host_permissions.includes("https://meet.google.com/*"));
  assert.ok(manifest.host_permissions.includes("https://teams.microsoft.com/*"));
  assert.ok(manifest.host_permissions.includes("https://*.zoom.us/*"));
  assert.ok(
    Array.isArray(manifest.optional_host_permissions) &&
      manifest.optional_host_permissions.includes("http://127.0.0.1/*"),
  );
  assert.equal(
    manifest.content_security_policy?.extension_pages,
    "script-src 'self'; object-src 'self'",
  );
});

test("Chromium MV3 manifest meets Chrome Web Store requirements without Firefox keys", () => {
  const manifestPath = path.join(distChromium, "manifest.json");
  assert.ok(fs.existsSync(manifestPath), "dist-chromium/manifest.json must exist");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.minimum_chrome_version, "120");
  assert.deepEqual(manifest.background, {
    service_worker: "background.js",
    type: "module",
  });
  assert.deepEqual(manifest.side_panel, { default_path: "sidebar.html" });
  assert.ok(manifest.permissions.includes("sidePanel"));
  assert.ok(!manifest.permissions.includes("downloads"));
  assert.equal(manifest.sidebar_action, undefined);
  assert.equal(manifest.browser_specific_settings, undefined);
});

test("Locale message files exist in EN and zh_CN with <= 45 char names and <= 132 char descriptions", () => {
  for (const locale of ["en", "zh_CN"]) {
    const p = path.join(extDir, "_locales", locale, "messages.json");
    assert.ok(fs.existsSync(p), `Missing locale file: ${p}`);
    const messages = JSON.parse(fs.readFileSync(p, "utf8"));
    assert.ok(messages.extensionName?.message?.length > 0);
    assert.ok(
      messages.extensionName.message.length <= 45,
      `${locale} extensionName exceeds 45 chars (${messages.extensionName.message.length})`,
    );
    assert.ok(messages.extensionDescription?.message?.length > 0);
    assert.ok(
      messages.extensionDescription.message.length <= 132,
      `${locale} extensionDescription exceeds 132 chars (${messages.extensionDescription.message.length})`,
    );
  }
});

test("All PNG icons have valid magic bytes and exact 16/32/48/128 IHDR pixel dimensions", () => {
  for (const dir of [extDir, distFirefox, distChromium]) {
    for (const size of [16, 32, 48, 128]) {
      const iconPath = path.join(dir, "icons", `icon-${size}.png`);
      assert.ok(fs.existsSync(iconPath), `Missing icon ${iconPath}`);
      const buf = fs.readFileSync(iconPath);
      assert.ok(buf.subarray(0, 8).equals(PNG_MAGIC), `Invalid PNG signature in ${iconPath}`);
      assert.equal(buf.subarray(12, 16).toString("ascii"), "IHDR");
      assert.equal(buf.readUInt32BE(16), size, `Width mismatch on ${iconPath}`);
      assert.equal(buf.readUInt32BE(20), size, `Height mismatch on ${iconPath}`);
    }
  }
});

test("Zero eval, new Function, innerHTML, inline scripts, or remote URLs; Modern Web Guidance CSS/HTML verified", () => {
  const forbiddenCodeRules = [
    { re: /\beval\s*\(/, name: "eval()" },
    { re: /\bnew\s+Function\s*\(/, name: "new Function()" },
    { re: /\bsetTimeout\s*\(\s*["'`]/, name: "string setTimeout" },
    { re: /\bsetInterval\s*\(\s*["'`]/, name: "string setInterval" },
    { re: /\.innerHTML\s*=/, name: ".innerHTML =" },
    { re: /\.outerHTML\s*=/, name: ".outerHTML =" },
    { re: /\binsertAdjacentHTML\s*\(/, name: "insertAdjacentHTML(" },
    { re: /\bdocument\.write\s*\(/, name: "document.write(" },
  ];

  for (const dir of [path.join(root, "src"), extDir, distFirefox, distChromium]) {
    for (const file of listFiles(dir)) {
      if (file.endsWith(".ts") || file.endsWith(".js")) {
        const text = fs.readFileSync(file, "utf8");
        for (const rule of forbiddenCodeRules) {
          assert.equal(
            rule.re.test(text),
            false,
            `Forbidden ${rule.name} found in ${path.relative(root, file)}`,
          );
        }
      } else if (file.endsWith(".html")) {
        const html = fs.readFileSync(file, "utf8");
        const scripts = html.match(/<script\b[^>]*>/gi) ?? [];
        for (const tag of scripts) {
          assert.match(tag, /\bsrc\s*=\s*["'][^"']+["']/i, `Inline script in ${file}: ${tag}`);
        }
        assert.equal(/\son[a-z]+\s*=/i.test(html), false, `Inline handler in ${file}`);
        const anchorTags = html.match(/<a\b[^>]*>/gi) ?? [];
        for (const aTag of anchorTags) {
          const hrefMatch = /\bhref\s*=\s*["']([^"']+)["']/i.exec(aTag);
          if (hrefMatch && /^https?:\/\//i.test(hrefMatch[1]!)) {
            assert.match(
              hrefMatch[1]!,
              /^https:\/\/isot\.si\/(?:zh\/)?mutejot\/(?:privacy\/)?$/i,
              `Non-allowlisted external link in ${file}: ${hrefMatch[1]}`,
            );
            assert.match(aTag, /\btarget\s*=\s*["']_blank["']/i, `Missing target="_blank" in ${file}`);
            assert.match(
              aTag,
              /\brel\s*=\s*["'][^"']*\bnoopener\b[^"']*\bnoreferrer\b[^"']*["']/i,
              `Missing rel="noopener noreferrer" in ${file}`,
            );
          }
        }
        const htmlNoSafeLinks = html
          .replace(/\bplaceholder\s*=\s*["'][^"']*["']/gi, "")
          .replace(
            /<a\b[^>]*\bhref\s*=\s*["']https:\/\/isot\.si\/(?:zh\/)?mutejot\/(?:privacy\/)?["'][^>]*>/gi,
            "",
          );
        assert.equal(/https?:\/\//i.test(htmlNoSafeLinks), false, `External resource URL in ${file}`);
        assert.match(html, /<meta\s+name=["']color-scheme["']\s+content=["']light dark["']\s*>/i);
        // Native <dialog> must not carry redundant role="dialog" or aria-modal
        const dialogTags = html.match(/<dialog\b[^>]*>/gi) ?? [];
        for (const dTag of dialogTags) {
          assert.equal(/\brole\s*=\s*["']dialog["']/i.test(dTag), false);
          assert.equal(/\baria-modal\s*=/i.test(dTag), false);
        }
      } else if (file.endsWith(".css")) {
        const css = fs.readFileSync(file, "utf8");
        assert.equal(/https?:\/\//i.test(css), false, `External URL in ${file}`);
        assert.match(css, /dialog:modal[\s\S]*overscroll-behavior:\s*contain/);
        assert.match(css, /dialog::backdrop[\s\S]*overflow:\s*hidden[\s\S]*overscroll-behavior:\s*contain/);
        assert.match(css, /:user-invalid/);
      }
    }
  }
});

test("Packaged .xpi, -source.zip, and chromium .zip archives verify CRC32 integrity and unminified JS", async () => {
  const xpiPath = path.join(distExt, "mutejot-firefox-0.1.0.xpi");
  const srcZipPath = path.join(distExt, "mutejot-firefox-0.1.0-source.zip");
  const crZipPath = path.join(distExt, "mutejot-chromium-0.1.0.zip");

  for (const archivePath of [xpiPath, srcZipPath, crZipPath]) {
    assert.ok(fs.existsSync(archivePath), `Missing package: ${archivePath}`);
    const stat = fs.statSync(archivePath);
    assert.ok(stat.size > 4096, `Unexpectedly small archive (${stat.size}B): ${archivePath}`);
  }

  const xpiEntries = await readZipEntries(new Uint8Array(fs.readFileSync(xpiPath)));
  assert.ok(xpiEntries.has("manifest.json"));
  assert.ok(xpiEntries.has("background.js"));
  assert.ok(xpiEntries.has("caption-observer.js"));
  assert.ok(xpiEntries.has("popup.html"));
  assert.ok(xpiEntries.has("sidebar.html"));
  assert.ok(xpiEntries.has("hub.html"));

  const bgJs = decodeUtf8(xpiEntries.get("background.js")!);
  assert.ok(bgJs.split("\n").length > 80, "Firefox background.js must be readable unminified JS");

  const crEntries = await readZipEntries(new Uint8Array(fs.readFileSync(crZipPath)));
  for (const expected of [
    "manifest.json",
    "background.js",
    "caption-observer.js",
    "popup.html",
    "popup.js",
    "sidebar.html",
    "sidebar.js",
    "hub.html",
    "hub.js",
    "styles/ui.css",
  ]) {
    assert.ok(crEntries.has(expected), `Missing ${expected} in Chromium ZIP`);
  }
  for (const key of crEntries.keys()) {
    assert.ok(!key.endsWith(".map"), `Source map forbidden in Chromium ZIP: ${key}`);
    assert.ok(!key.endsWith(".md"), `Markdown doc forbidden in Chromium ZIP: ${key}`);
    assert.ok(!key.endsWith(".ts"), `TypeScript source forbidden in Chromium ZIP: ${key}`);
    assert.ok(!key.includes("test"), `Test file forbidden in Chromium ZIP: ${key}`);
  }
  const crManifestInZip = JSON.parse(decodeUtf8(crEntries.get("manifest.json")!));
  assert.equal(crManifestInZip.browser_specific_settings, undefined);
  assert.equal(crManifestInZip.sidebar_action, undefined);
  assert.deepEqual(crManifestInZip.permissions, ["storage", "unlimitedStorage", "tabs", "sidePanel"]);
  assert.equal(crManifestInZip.host_permissions.length, 6);

  const srcEntries = await readZipEntries(new Uint8Array(fs.readFileSync(srcZipPath)));
  assert.ok(srcEntries.has("package.json"));
  assert.ok(srcEntries.has("tsconfig.json"));
  assert.ok(srcEntries.has("BUILD.md"));
  assert.ok(srcEntries.has("AMO-REVIEWER-NOTES.md"));
  assert.ok(srcEntries.has("CHROMEWEBSTORE.md"));
  assert.ok(srcEntries.has("amo-metadata.json"));
  assert.ok(srcEntries.has("README.md"));
  assert.ok(srcEntries.has("README.zh-CN.md"));
  assert.ok(srcEntries.has("scripts/build-extension.mjs"));
  assert.ok(srcEntries.has("src/background/background.ts"));
  for (const key of srcEntries.keys()) {
    assert.ok(!key.startsWith("node_modules/"), "node_modules must be excluded from -source.zip");
    assert.ok(!key.startsWith("dist-firefox/"), "dist-firefox must be excluded from -source.zip");
    assert.ok(!key.startsWith(".git/"), ".git must be excluded from -source.zip");
  }
});

test("All MuteJot UI pages (popup, sidebar, hub) include hardened isot.si official and privacy links", () => {
  const pages = [
    { file: "popup.html", homeId: "popup-link-home", privacyId: "popup-link-privacy" },
    { file: "sidebar.html", homeId: "sb-link-home", privacyId: "sb-link-privacy" },
    { file: "hub.html", homeId: "hub-link-home", privacyId: "hub-link-privacy" },
  ];

  for (const dir of [extDir, distFirefox, distChromium]) {
    for (const page of pages) {
      const html = fs.readFileSync(path.join(dir, page.file), "utf8");
      const homeRe = new RegExp(
        `<a\\b[^>]*id="${page.homeId}"[^>]*href="https:\\/\\/isot\\.si\\/mutejot\\/"[^>]*target="_blank"[^>]*rel="noopener noreferrer"[^>]*>isot\\.si\\/mutejot<\\/a>`,
      );
      const privacyRe = new RegExp(
        `<a\\b[^>]*id="${page.privacyId}"[^>]*href="https:\\/\\/isot\\.si\\/mutejot\\/privacy\\/"[^>]*target="_blank"[^>]*rel="noopener noreferrer"[^>]*>Privacy<\\/a>`,
      );
      assert.match(html, homeRe, `Missing official isot.si link in ${path.relative(root, path.join(dir, page.file))}`);
      assert.match(html, privacyRe, `Missing privacy isot.si link in ${path.relative(root, path.join(dir, page.file))}`);
    }
  }
});
