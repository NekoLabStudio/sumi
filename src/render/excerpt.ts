import { parseFragment, serializeOuter, type DefaultTreeAdapterMap } from "parse5";
import { escapeHtml } from "../content/safe-html.js";
import type { SerializedPost } from "./engine.js";

const omitted = new Set(["figure", "picture", "img", "video", "audio", "iframe", "script", "style", "template"]);

// Keep inline formatting, but leave media and its captions on the post page.
function prose(node: DefaultTreeAdapterMap["childNode"]): string {
  if (node.nodeName === "#text" && "value" in node) return node.value;
  if (!("tagName" in node)) return "";
  if (node.tagName === "br") return " ";
  node.childNodes = node.childNodes.filter(child => !("tagName" in child && omitted.has(child.tagName)));
  return node.childNodes.map(prose).join("") + (["p", "li", "div", "tr"].includes(node.tagName) ? " " : "");
}

type ExcerptInput = Pick<SerializedPost, "html" | "markdown" | "excerptHtml" | "hasMore">;

// Sumi v2 finished the current block after reaching the word budget.
export function postExcerpt(post: ExcerptInput, words = 70) {
  if (!post?.html || /<!--\s*more\s*-->/i.test(post.markdown)) {
    return { excerptHtml: post?.excerptHtml, hasMore: post?.hasMore };
  }
  const limit = Number.isSafeInteger(words) && words > 0 ? words : 70;
  const kept: string[] = [];
  let count = 0;
  for (const block of parseFragment(post.html).childNodes) {
    if ("tagName" in block && omitted.has(block.tagName)) continue;
    const text = prose(block).trim();
    if (!text) continue;
    if (count >= limit) {
      const html = kept.join("\n");
      return { excerptHtml: html.endsWith("</p>") ? html.slice(0, -4) + "…</p>" : html + "\n<p>…</p>", hasMore: true };
    }
    const tokens = text.split(/\s+/);
    if (!count && tokens.length > limit * 1.5) {
      return { excerptHtml: `<p>${escapeHtml(tokens.slice(0, limit).join(" "))}…</p>`, hasMore: true };
    }
    kept.push(serializeOuter(block));
    count += tokens.length;
  }
  return { excerptHtml: kept.join("\n") || post.html, hasMore: false };
}
