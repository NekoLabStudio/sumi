import { parseFragment, type DefaultTreeAdapterMap } from "parse5";

export interface Span { text: string; url?: string }
export interface Block { quote: boolean; spans: Span[] }

export function webLink(raw: string, base?: string): string | undefined {
  try {
    if (!raw.trim() || raw.startsWith("#")) return;
    const url = new URL(raw, base);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return;
    return /^https?:\/\//i.test(raw) ? raw : url.href;
  } catch { return; }
}

// Preserve link boundaries through formatting and truncation. Never interpret
// an @ or # in a headline as sufficient evidence that it isn't a source link.
export function blocksFromHtml(html: string, base?: string): Block[] {
  const blocks: Block[] = [];
  let spans: Span[] = [];
  function flush(quote: boolean) {
    while (spans.length && !spans[0]!.text.trim()) spans.shift();
    while (spans.length && !spans.at(-1)!.text.trim()) spans.pop();
    if (spans.length) {
      spans[0]!.text = spans[0]!.text.trimStart();
      spans.at(-1)!.text = spans.at(-1)!.text.trimEnd();
      blocks.push({ quote, spans });
    }
    spans = [];
  }
  function visit(node: DefaultTreeAdapterMap["childNode"], quote: boolean) {
    if ("value" in node && node.nodeName === "#text") {
      // A formatted <br> can be followed by a source newline in HTML.
      const value = spans.at(-1)?.text === "\n" ? node.value.replace(/^\r?\n/, "") : node.value;
      spans.push({ text: value.replace(/\u00a0/g, " ") });
      return;
    }
    if (!("tagName" in node)) return;
    const tag = node.tagName;
    if (["script", "style", "template", "video", "audio", "iframe"].includes(tag)) return;
    if (tag === "br") { spans.push({ text: "\n" }); return; }
    const boundary = /^(p|div|li|blockquote|h[1-6]|pre|tr|figure)$/.test(tag);
    if (boundary) flush(quote);
    const firstBlock = blocks.length;
    const start = spans.length;
    const nested = quote || tag === "blockquote";
    for (const child of node.childNodes) visit(child, nested);
    if (tag === "a") {
      const raw = node.attrs.find(a => a.name === "href")?.value.trim() ?? "";
      const url = webLink(raw, base);
      if (url) {
        const label = spans.splice(start).map(s => s.text).join("").trim();
        spans.push({ text: label || url, url });
      }
    }
    if (boundary) flush(nested);
    if (tag === "blockquote" && blocks.length > firstBlock + 1) {
      const children = blocks.splice(firstBlock);
      blocks.push({ quote: true, spans: children.flatMap((b, i) => i ? [{ text: "\n\n" }, ...b.spans] : b.spans) });
    }
  }
  for (const node of parseFragment(html).childNodes) visit(node, false);
  flush(false);
  return blocks;
}

export function plainSpan({ text, url }: Span): string {
  if (!url) return text;
  const bare = (s: string) => s.replace(/^https?:\/\//i, "").replace(/\/$/, "");
  if (bare(text) === bare(url)) return url;
  if (/^@[\w.-]+(?:@[\w.-]+)?$/u.test(text) && /\/(?:@|users\/)[^/]+\/?$/.test(url)) return text;
  if (/^#[\p{L}\p{N}_]+$/u.test(text) && /\/tags?\//i.test(url)) return text;
  return text + " (" + url + ")";
}

export function plainBody(html: string, base?: string): string {
  return blocksFromHtml(html, base).map(block => {
    const text = block.spans.map(plainSpan).join("").replace(/[ \t]*\n+/g, "\n");
    return block.quote ? "“" + text + "”" : text;
  }).join("\n\n");
}
