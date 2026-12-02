/**
 * Minimal, safe Markdown subset parser (task A10). Produces a plain data tree; the React component renders it with
 * normal escaped text nodes. There is no raw HTML, no images, and links are only kept for http(s) URLs.
 * Supported: ATX headings ("#" to "######", rendered as section sub-headings), paragraphs, "-"/"*" bullet lists, "1." numbered
 * lists, fenced code blocks, `code`, **bold**, *italic*, [text](url).
 */

export type Inline =
  | { t: "text"; v: string }
  | { t: "code"; v: string }
  | { t: "strong"; c: Inline[] }
  | { t: "em"; c: Inline[] }
  | { t: "link"; href: string; c: Inline[] };

export type Block =
  | { t: "h"; level: 1 | 2 | 3 | 4 | 5 | 6; c: Inline[] }
  | { t: "p"; c: Inline[] }
  | { t: "ul"; items: Inline[][] }
  | { t: "ol"; items: Inline[][] }
  | { t: "pre"; v: string };

export const MAX_INPUT_CHARS = 40_000;

/** Returns a normalised http(s) URL, or null. Rejects javascript:, data:, credentials and malformed input. */
export function safeHref(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (u.username || u.password) return null;
    return u.toString();
  } catch {
    return null;
  }
}

export function parseInline(src: string, depth = 0): Inline[] {
  const out: Inline[] = [];
  let buf = "";
  const flush = () => {
    if (buf) out.push({ t: "text", v: buf });
    buf = "";
  };
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "`") {
      const j = src.indexOf("`", i + 1);
      if (j > i + 1) {
        flush();
        out.push({ t: "code", v: src.slice(i + 1, j) });
        i = j + 1;
        continue;
      }
    } else if (depth < 3 && ch === "*" && src[i + 1] === "*") {
      const j = src.indexOf("**", i + 2);
      if (j > i + 2) {
        flush();
        out.push({ t: "strong", c: parseInline(src.slice(i + 2, j), depth + 1) });
        i = j + 2;
        continue;
      }
    } else if (depth < 3 && ch === "*" && src[i + 1] !== " " && src[i + 1] !== "*") {
      const j = src.indexOf("*", i + 1);
      if (j > i + 1 && src[j - 1] !== " ") {
        flush();
        out.push({ t: "em", c: parseInline(src.slice(i + 1, j), depth + 1) });
        i = j + 1;
        continue;
      }
    } else if (depth < 3 && ch === "[") {
      const m = /^\[([^\]\n]{1,200})\]\(([^)\s]{1,2000})\)/.exec(src.slice(i));
      if (m) {
        const href = safeHref(m[2]);
        if (href) {
          flush();
          out.push({ t: "link", href, c: parseInline(m[1], depth + 1) });
          i += m[0].length;
          continue;
        }
      }
    }
    buf += ch;
    i++;
  }
  flush();
  return out;
}

export function parseMarkdown(input: string): Block[] {
  const lines = input.slice(0, MAX_INPUT_CHARS).replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let para: string[] = [];
  const flushPara = () => {
    if (para.length) blocks.push({ t: "p", c: parseInline(para.join(" ")) });
    para = [];
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line)) {
      flushPara();
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) code.push(lines[i++]);
      i++;
      blocks.push({ t: "pre", v: code.join("\n") });
      continue;
    }
    if (!line.trim()) {
      flushPara();
      i++;
      continue;
    }
    const h = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (h && h[2].trim()) {
      flushPara();
      blocks.push({ t: "h", level: h[1].length as 1 | 2 | 3 | 4 | 5 | 6, c: parseInline(h[2].trim()) });
      i++;
      continue;
    }
    const ul = /^\s*[-*]\s+(.*)$/.exec(line);
    const ol = /^\s*\d{1,3}[.)]\s+(.*)$/.exec(line);
    if (ul || ol) {
      flushPara();
      const ordered = !!ol;
      const items: Inline[][] = [];
      while (i < lines.length) {
        const m = ordered ? /^\s*\d{1,3}[.)]\s+(.*)$/.exec(lines[i]) : /^\s*[-*]\s+(.*)$/.exec(lines[i]);
        if (!m) break;
        items.push(parseInline(m[1]));
        i++;
      }
      blocks.push(ordered ? { t: "ol", items } : { t: "ul", items });
      continue;
    }
    para.push(line.trim());
    i++;
  }
  flushPara();
  return blocks;
}
