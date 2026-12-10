/**
 * Front matter for Markdown files, in the YAML subset Sumi has always used.
 *
 * Sumi v2 sites were edited by hand and read with a forgiving line-based
 * parser: a line splits at its first colon and the rest is the value, so
 * `title: Note: a thing` or `title: [Draft] Post` are fine. Strict YAML would
 * reject or misread those files, so imports and the CLI keep v2's rules. The
 * writer quotes anything that isn't plainly safe, so what Sumi writes reads
 * back exactly here and in any YAML parser.
 */

export type FrontmatterValue = string | number | boolean | FrontmatterValue[] | { [key: string]: FrontmatterValue };

export interface MarkdownDocument {
  meta: Record<string, FrontmatterValue>;
  body: string;
}

/** Front matter keys a list item file uses for itself; anything else is one of the item's own fields. */
export const RESERVED_COLLECTION_ITEM_KEYS = new Set(["title", "slug", "draft", "status", "updated"]);

/** Splits a Markdown file into front matter and body. Files without front matter get empty meta. */
export function parseFrontmatter(source: string): MarkdownDocument {
  const normalized = source.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { meta: {}, body: normalized };
  }
  const close = normalized.indexOf("\n---\n", 3);
  if (close !== -1) {
    return {
      meta: parseBlock(normalized.slice(4, close)),
      body: normalized.slice(close + 5).replace(/^\n+/, ""),
    };
  }
  if (normalized.endsWith("\n---") && normalized.length >= 8) {
    return { meta: parseBlock(normalized.slice(4, -4)), body: "" };
  }
  return { meta: {}, body: normalized };
}

/** Writes front matter (undefined values and empty lists are left out) followed by the Markdown body. */
export function stringifyFrontmatter(meta: Record<string, unknown>, body: string): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(meta)) {
    writeEntry(lines, key, value, "");
  }
  const head = `---\n${lines.map((line) => `${line}\n`).join("")}---\n`;
  const trimmedBody = body.trimEnd();
  return trimmedBody ? `${head}\n${trimmedBody}\n` : head;
}

/**
 * Reads a front matter value as text. Unquoted scalars such as `title: 1984`
 * come back as numbers or booleans, but the author meant the text.
 */
export function frontmatterString(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return null;
}

// --- Reading ---

function parseBlock(block: string): Record<string, FrontmatterValue> {
  const lines = block.split("\n");
  const output: Record<string, FrontmatterValue> = {};
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    const colon = line.indexOf(":");
    if (!line.trim() || line.startsWith(" ") || line.startsWith("#") || colon === -1) {
      index += 1;
      continue;
    }
    const key = line.slice(0, colon).trim();
    const rawValue = line.slice(colon + 1).trim();
    index += 1;
    if (rawValue) {
      output[key] = parseScalar(rawValue);
      continue;
    }
    const nested: string[] = [];
    while (index < lines.length && (lines[index]!.startsWith("  ") || !lines[index]!.trim())) {
      nested.push(lines[index]!);
      index += 1;
    }
    output[key] = parseNested(nested);
  }
  return output;
}

function parseNested(lines: string[]): FrontmatterValue {
  const content = lines.filter((line) => line.trim());
  if (content.length > 0 && content.every((line) => line.trim().startsWith("- "))) {
    return content.map((line) => parseScalar(line.trim().slice(2)));
  }

  const object: Record<string, FrontmatterValue> = {};
  let index = 0;
  while (index < content.length) {
    const trimmed = content[index]!.trim();
    const colon = trimmed.indexOf(":");
    index += 1;
    if (colon === -1) continue;
    const key = trimmed.slice(0, colon).trim();
    const value = trimmed.slice(colon + 1).trim();
    if (value) {
      object[key] = parseScalar(value);
      continue;
    }
    const child: string[] = [];
    while (index < content.length && content[index]!.startsWith("    ")) {
      child.push(content[index]!.slice(2));
      index += 1;
    }
    object[key] = parseNested(child);
  }
  return object;
}

function parseScalar(raw: string): FrontmatterValue {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(["\\nt])/g, (_, ch: string) => (ch === "n" ? "\n" : ch === "t" ? "\t" : ch));
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    return inner ? inner.split(",").map((part) => parseScalar(part)) : [];
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  // Long digit strings (such as Mastodon status IDs) stay text: numbers lose precision past 2^53
  if (/^-?\d+(\.\d+)?$/.test(trimmed) && trimmed.replace(/^-/, "").length <= 15) {
    return Number(trimmed);
  }
  return trimmed;
}

// --- Writing ---

function writeEntry(lines: string[], key: string, value: unknown, indent: string): void {
  if (value === undefined || value === null) return;
  if (Array.isArray(value)) {
    if (value.length === 0) return;
    lines.push(`${indent}${key}:`);
    for (const item of value) lines.push(`${indent}  - ${formatScalar(item)}`);
    return;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined && v !== null);
    if (entries.length === 0) return;
    lines.push(`${indent}${key}:`);
    for (const [childKey, childValue] of entries) writeEntry(lines, childKey, childValue, `${indent}  `);
    return;
  }
  lines.push(`${indent}${key}: ${formatScalar(value)}`);
}

/** Quotes text unless it can only be read back as that same text. */
function formatScalar(value: unknown): string {
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  const text = String(value);
  const plain =
    /^[A-Za-z0-9._/+-][A-Za-z0-9._:/@+ -]*$/.test(text) &&
    !/:(\s|$)|\s$/.test(text) &&
    !/^(true|false|null|~|yes|no|on|off)$/i.test(text) &&
    !/^-?\d+(\.\d+)?$/.test(text) &&
    !text.startsWith("- ");
  if (plain) return text;
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\t/g, "\\t")}"`;
}
