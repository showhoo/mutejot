/**
 * Strict Safe DOM Construction & Sanitization Utilities (`src/shared/dom-safe.ts`).
 *
 * ZERO `innerHTML`, ZERO `outerHTML`, ZERO `insertAdjacentHTML`, ZERO `document.write`.
 * Every dynamic UI node is created through `el()` and text nodes (`textContent`),
 * and every URL/HTML/XML string is sanitized before storage or export.
 */

export type SafeChild = Node | string | number | boolean | null | undefined;

export interface SafeElAttrs {
  id?: string;
  className?: string;
  text?: string;
  title?: string;
  type?: string;
  name?: string;
  value?: string;
  placeholder?: string;
  href?: string;
  src?: string;
  alt?: string;
  target?: string;
  rel?: string;
  role?: string;
  htmlFor?: string;
  tabIndex?: number;
  rows?: number;
  autocomplete?: string;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  disabled?: boolean;
  hidden?: boolean;
  checked?: boolean;
  selected?: boolean;
  required?: boolean;
  readOnly?: boolean;
  dataset?: Record<string, string | undefined>;
  aria?: Record<string, string | boolean | undefined>;
  attrs?: Record<string, string | undefined>;
  on?: Partial<{
    [K in keyof HTMLElementEventMap]: (ev: HTMLElementEventMap[K]) => void;
  }>;
}

const CONTROL_CHARS_RE = /[\x00-\x1F\x7F]/g;

/**
 * Sanitizes a URI for safe assignment to `href` or `src`.
 * Only permits `http:`, `https:`, `mailto:`, `#fragment`, or safe relative paths.
 * Blocks `javascript:`, `vbscript:`, `data:`, and control-character smuggling.
 */
export function sanitizeUri(raw: string): string {
  if (!raw || typeof raw !== "string") return "";
  const cleaned = raw.replace(CONTROL_CHARS_RE, "").trim();
  if (!cleaned) return "";

  if (cleaned.startsWith("#") || cleaned.startsWith("/") || cleaned.startsWith("./")) {
    return cleaned.startsWith("//") ? "" : cleaned;
  }

  try {
    const parsed = new URL(cleaned);
    if (
      parsed.protocol === "https:" ||
      parsed.protocol === "http:" ||
      parsed.protocol === "mailto:"
    ) {
      return parsed.href;
    }
    return "";
  } catch {
    return "";
  }
}

const SENSITIVE_URL_PARAMS = new Set([
  "pwd",
  "password",
  "passwd",
  "passcode",
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "auth",
  "authorization",
  "api_key",
  "apikey",
  "key",
  "secret",
  "tk",
  "zak",
  "jwt",
  "code",
  "session",
  "sig",
  "signature",
]);

/**
 * Strips meeting passwords, join tokens, and credentials from meeting URLs before local storage.
 */
export function sanitizeMeetingUrl(rawUrl: string): string {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.replace(CONTROL_CHARS_RE, "").trim();
  if (!trimmed) return "";

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "";
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return "";
  }

  parsed.username = "";
  parsed.password = "";

  const safeEntries: string[] = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    const lower = k.toLowerCase();
    if (
      SENSITIVE_URL_PARAMS.has(lower) ||
      lower.endsWith("_token") ||
      lower.endsWith("_key") ||
      lower.endsWith("_secret") ||
      lower.endsWith("_pwd")
    ) {
      continue;
    }
    safeEntries.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  }

  const query = safeEntries.length > 0 ? `?${safeEntries.join("&")}` : "";
  return `${parsed.origin}${parsed.pathname}${query}`;
}

/**
 * Removes all child nodes from an element safely without using innerHTML.
 */
export function clearChildren(node: Element | DocumentFragment): void {
  if (typeof node.replaceChildren === "function") {
    node.replaceChildren();
    return;
  }
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

/**
 * Creates a DOM element strictly using DOM APIs (`createElement`, `textContent`, `addEventListener`).
 */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: SafeElAttrs | null,
  ...children: SafeChild[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);

  if (attrs) {
    if (attrs.id !== undefined) node.id = attrs.id;
    if (attrs.className !== undefined) node.className = attrs.className;
    if (attrs.text !== undefined) node.textContent = attrs.text;
    if (attrs.title !== undefined) node.title = attrs.title;
    if (attrs.role !== undefined) node.setAttribute("role", attrs.role);
    if (attrs.tabIndex !== undefined) node.tabIndex = attrs.tabIndex;
    if (attrs.hidden !== undefined) node.hidden = attrs.hidden;

    if (attrs.type !== undefined) node.setAttribute("type", attrs.type);
    if (attrs.name !== undefined) node.setAttribute("name", attrs.name);
    if (attrs.placeholder !== undefined) node.setAttribute("placeholder", attrs.placeholder);
    if (attrs.autocomplete !== undefined) node.setAttribute("autocomplete", attrs.autocomplete);
    if (attrs.pattern !== undefined) node.setAttribute("pattern", attrs.pattern);
    if (attrs.minLength !== undefined) node.setAttribute("minlength", String(attrs.minLength));
    if (attrs.maxLength !== undefined) node.setAttribute("maxlength", String(attrs.maxLength));
    if (attrs.rows !== undefined) node.setAttribute("rows", String(attrs.rows));
    if (attrs.alt !== undefined) node.setAttribute("alt", attrs.alt);
    if (attrs.htmlFor !== undefined) node.setAttribute("for", attrs.htmlFor);
    if (attrs.target !== undefined) node.setAttribute("target", attrs.target);
    if (attrs.rel !== undefined) node.setAttribute("rel", attrs.rel);

    if (attrs.href !== undefined) {
      const safeHref = sanitizeUri(attrs.href);
      if (safeHref) node.setAttribute("href", safeHref);
    }
    if (attrs.src !== undefined) {
      const safeSrc = sanitizeUri(attrs.src);
      if (safeSrc) node.setAttribute("src", safeSrc);
    }

    if (attrs.value !== undefined) {
      if (
        node instanceof HTMLInputElement ||
        node instanceof HTMLTextAreaElement ||
        node instanceof HTMLSelectElement ||
        node instanceof HTMLOptionElement
      ) {
        node.value = attrs.value;
      } else {
        node.setAttribute("value", attrs.value);
      }
    }

    if (attrs.disabled !== undefined) {
      if (attrs.disabled) node.setAttribute("disabled", "");
      else node.removeAttribute("disabled");
    }
    if (attrs.checked !== undefined && node instanceof HTMLInputElement) {
      node.checked = attrs.checked;
    }
    if (attrs.selected !== undefined && node instanceof HTMLOptionElement) {
      node.selected = attrs.selected;
    }
    if (attrs.required !== undefined) {
      if (attrs.required) node.setAttribute("required", "");
      else node.removeAttribute("required");
    }
    if (attrs.readOnly !== undefined) {
      if (attrs.readOnly) node.setAttribute("readonly", "");
      else node.removeAttribute("readonly");
    }

    if (attrs.dataset) {
      for (const [k, v] of Object.entries(attrs.dataset)) {
        if (v !== undefined) node.dataset[k] = v;
      }
    }
    if (attrs.aria) {
      for (const [k, v] of Object.entries(attrs.aria)) {
        if (v === undefined) continue;
        const attrName = k.startsWith("aria-") ? k : `aria-${k}`;
        node.setAttribute(attrName, String(v));
      }
    }
    if (attrs.attrs) {
      for (const [k, v] of Object.entries(attrs.attrs)) {
        if (v === undefined) continue;
        // Block unsafe inline event handler attributes even via generic attrs
        if (/^on/i.test(k)) continue;
        node.setAttribute(k, v);
      }
    }
    if (attrs.on) {
      for (const [evName, handler] of Object.entries(attrs.on)) {
        if (typeof handler === "function") {
          node.addEventListener(evName, handler as EventListener);
        }
      }
    }
  }

  for (const child of children) {
    if (child === null || child === undefined || child === false || child === true) continue;
    if (typeof child === "string" || typeof child === "number") {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }

  return node;
}

/** Strict HTML5 entity escaper for text and attributes. */
export function escapeHtml(input: string): string {
  if (!input) return "";
  return String(input)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Strips characters forbidden by the W3C XML 1.0 (Fifth Edition) `Char` production:
 * - C0 control chars except TAB (\x09), LF (\x0A), CR (\x0D)
 * - Unpaired UTF-16 high/low surrogates (while preserving valid astral emoji surrogate pairs!)
 * - Unicode non-characters \uFFFE and \uFFFF
 */
export function stripInvalidXml10Chars(input: string): string {
  if (!input) return "";
  return String(input)
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, "");
}

/**
 * Strict XML 1.0 escaper for OOXML (`.docx`).
 */
export function escapeXml(input: string): string {
  if (!input) return "";
  return stripInvalidXml10Chars(input)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

const WINDOWS_RESERVED_FILENAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function stripControlChars(input: string): string {
  if (!input) return "";
  return String(input).replace(CONTROL_CHARS_RE, "");
}

/**
 * Slices a string to at most `maxUnits` UTF-16 code units without splitting a
 * valid UTF-16 surrogate pair (e.g., astral emoji or CJK Extension B characters).
 */
export function safeSlice(input: string, maxUnits: number): string {
  if (!input || maxUnits <= 0) return "";
  if (input.length <= maxUnits) return input;
  const lastCode = input.charCodeAt(maxUnits - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    return input.slice(0, maxUnits - 1);
  }
  return input.slice(0, maxUnits);
}

export function slugifyFilename(title: string, fallback = "mutejot-meeting"): string {
  const cleaned = safeSlice(
    stripControlChars(String(title || ""))
      .trim()
      .replace(/[<>:"/\\|?*]+/g, " ")
      .replace(/[^\p{L}\p{N}\s_-]+/gu, "")
      .replace(/[\s_]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-+|-+$/g, ""),
    64,
  ).replace(/[-.]+$/g, "");
  if (!cleaned) return fallback;
  if (WINDOWS_RESERVED_FILENAME_RE.test(cleaned)) {
    return `${fallback}-${cleaned.toLowerCase()}`;
  }
  return cleaned;
}

/**
 * Masks an API key for display in settings inputs/labels. Never reveals the full secret.
 */
export function maskApiKey(rawKey: string): string {
  const trimmed = String(rawKey || "").trim();
  if (!trimmed) return "";
  if (trimmed.length <= 8) return "••••••••";
  return `${trimmed.slice(0, 3)}••••••${trimmed.slice(-4)}`;
}

/**
 * Appends inline Markdown bold (`**text**`), italic (`*text*`), and code (`` `code` ``)
 * safely into a parent element using pure DOM nodes (zero innerHTML).
 */
function appendInlineMarkdown(parent: HTMLElement, text: string): void {
  const tokenRe = /(\*\*[^*]+\*\*|\*(?!\s)[^*]+(?<!\s)\*|`[^`]+`)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      parent.appendChild(document.createTextNode(text.slice(lastIdx, match.index)));
    }
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**")) {
      parent.appendChild(el("strong", { text: token.slice(2, -2) }));
    } else if (token.startsWith("*") && token.endsWith("*")) {
      parent.appendChild(el("em", { text: token.slice(1, -1) }));
    } else if (token.startsWith("`") && token.endsWith("`")) {
      parent.appendChild(el("code", { text: token.slice(1, -1) }));
    }
    lastIdx = match.index + token.length;
  }
  if (lastIdx < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIdx)));
  }
}

/**
 * Safely renders Markdown summary text into a DocumentFragment using pure DOM nodes (zero innerHTML!).
 * Supports headings (#/##/###), bullet lists, task checkboxes (- [ ] / - [x]), tables, and paragraphs.
 */
export function renderMarkdownToFragment(markdown: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  const lines = String(markdown || "").split(/\r?\n/);

  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i] ?? "";
    const trimmed = rawLine.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(?:-{3,}|\*{3,})$/.test(trimmed)) {
      frag.appendChild(el("hr", { className: "md-hr" }));
      i++;
      continue;
    }

    // Headings (# to ####)
    const hMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (hMatch) {
      const level = hMatch[1]!.length;
      const tag = level === 1 ? "h2" : level === 2 ? "h3" : "h4";
      const headingEl = el(tag, { className: "md-heading" });
      appendInlineMarkdown(headingEl, hMatch[2]!);
      frag.appendChild(headingEl);
      i++;
      continue;
    }

    // Markdown table
    if (
      trimmed.startsWith("|") &&
      i + 1 < lines.length &&
      /^\|[\s:|-]+\|?$/.test((lines[i + 1] ?? "").trim())
    ) {
      const headerCells = trimmed
        .split("|")
        .map((c) => c.trim())
        .filter((c, idx, arr) => !(idx === 0 && !c) && !(idx === arr.length - 1 && !c));
      const theadRow = el("tr");
      for (const hc of headerCells) {
        theadRow.appendChild(el("th", { text: hc }));
      }
      const tbody = el("tbody");
      i += 2;
      while (i < lines.length && (lines[i] ?? "").trim().startsWith("|")) {
        const rowCells = (lines[i] ?? "")
          .trim()
          .split("|")
          .map((c) => c.trim())
          .filter((c, idx, arr) => !(idx === 0 && !c) && !(idx === arr.length - 1 && !c));
        const tr = el("tr");
        for (const rc of rowCells) {
          const td = el("td");
          appendInlineMarkdown(td, rc);
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
        i++;
      }
      frag.appendChild(
        el("div", { className: "md-table-wrap" }, el("table", { className: "md-table" }, el("thead", null, theadRow), tbody)),
      );
      continue;
    }

    // Ordered list (1. item)
    if (/^\d+\.\s+/.test(trimmed)) {
      const ol = el("ol", { className: "md-list md-olist" });
      while (i < lines.length && /^\d+\.\s+/.test((lines[i] ?? "").trim())) {
        const itemRaw = (lines[i] ?? "").trim().replace(/^\d+\.\s+/, "");
        const li = el("li");
        appendInlineMarkdown(li, itemRaw);
        ol.appendChild(li);
        i++;
      }
      frag.appendChild(ol);
      continue;
    }

    // Bullet / checklist list
    if (/^[-*]\s+/.test(trimmed)) {
      const ul = el("ul", { className: "md-list" });
      while (i < lines.length && /^[-*]\s+/.test((lines[i] ?? "").trim())) {
        const itemRaw = (lines[i] ?? "").trim().replace(/^[-*]\s+/, "");
        const checkMatch = /^\[([ xX])\]\s+(.+)$/.exec(itemRaw);
        const li = el("li");
        if (checkMatch) {
          const isDone = checkMatch[1]!.toLowerCase() === "x";
          li.className = isDone ? "md-task md-task-done" : "md-task";
          li.appendChild(el("span", { className: "md-checkbox", text: isDone ? "☑" : "☐", aria: { hidden: true } }));
          const span = el("span");
          appendInlineMarkdown(span, checkMatch[2]!);
          li.appendChild(span);
        } else {
          appendInlineMarkdown(li, itemRaw);
        }
        ul.appendChild(li);
        i++;
      }
      frag.appendChild(ul);
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const bq = el("blockquote", { className: "md-quote" });
      appendInlineMarkdown(bq, trimmed.replace(/^>\s*/, ""));
      frag.appendChild(bq);
      i++;
      continue;
    }

    // Paragraph
    const p = el("p", { className: "md-para" });
    appendInlineMarkdown(p, trimmed);
    frag.appendChild(p);
    i++;
  }

  return frag;
}
