import { describe, expect, it } from "vitest";
import { postExcerpt } from "../src/render/excerpt.js";
import { renderMarkdown } from "../src/content/markdown.js";

function preview(markdown: string, limit = 4) {
  return postExcerpt({ markdown, ...renderMarkdown(markdown) }, limit);
}

describe("post_excerpt", () => {
  it("finishes paragraphs and keeps inline formatting", () => {
    expect(preview("One.\n\nTwo **three** four five.\n\nSix.")).toEqual({
      excerptHtml: "<p>One.</p>\n<p>Two <strong>three</strong> four five.…</p>",
      hasMore: true,
    });
  });

  it("ignores trailing media when deciding whether there is more to read", () => {
    expect(preview("One.\n\nTwo three four.\n\n![photo](/photo.jpg)")).toEqual({
      excerptHtml: "<p>One.</p>\n<p>Two three four.</p>",
      hasMore: false,
    });
  });

  it("respects manual breaks", () => {
    expect(preview("Intro.\n\n<!-- more -->\n\nMore.")).toEqual({ excerptHtml: "<p>Intro.</p>", hasMore: true });
  });

  it("escapes plain text when shortening a long opening block", () => {
    expect(preview("One &lt;tag&gt; three four five six seven.")).toEqual({
      excerptHtml: "<p>One &lt;tag&gt; three four…</p>",
      hasMore: true,
    });
  });
});
