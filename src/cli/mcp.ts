import { createInterface } from "node:readline";
import { resolve, sep } from "node:path";
import { SUMI_VERSION } from "../env.js";
import { McpServer, mcpJson, mcpText, type McpResourceDefinition, type McpToolDefinition } from "../mcp/protocol.js";
import { resolveSiteTarget, SumiRemoteClient } from "./config.js";
import { EMBEDDED_DOCS, type EmbeddedDoc } from "./embedded-docs.js";
import { checkLocalTheme, loadLocalThemeDir, scaffoldLocalTheme } from "./theme-dev.js";

function resolveSafeWorkingDir(rawDir: string): string {
  const cwd = resolve(process.cwd());
  const resolved = resolve(cwd, rawDir);
  if (
    process.env.SUMI_MCP_ALLOW_ANY_DIR !== "1" &&
    resolved !== cwd &&
    !resolved.startsWith(cwd + sep)
  ) {
    throw new Error(`Theme directory must be inside the current working directory (${cwd}).`);
  }
  return resolved;
}

function searchEmbeddedDocs(query: string, limit = 8): Array<{ slug: string; title: string; score: number; snippet: string }> {
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (terms.length === 0) return [];

  const scored: Array<{ doc: EmbeddedDoc; score: number; snippet: string }> = [];
  for (const doc of EMBEDDED_DOCS) {
    const hayTitle = doc.title.toLowerCase();
    const haySlug = doc.slug.toLowerCase();
    const hayBody = doc.content.toLowerCase();

    let score = 0;
    let firstMatchIdx = -1;
    for (const term of terms) {
      if (hayTitle.includes(term)) score += 6;
      if (haySlug.includes(term)) score += 4;
      const idx = hayBody.indexOf(term);
      if (idx !== -1) {
        score += 2;
        if (firstMatchIdx === -1 || idx < firstMatchIdx) firstMatchIdx = idx;
      }
    }
    if (score === 0) continue;

    let snippet = doc.summary;
    if (firstMatchIdx !== -1) {
      const start = Math.max(0, firstMatchIdx - 80);
      const end = Math.min(doc.content.length, firstMatchIdx + 200);
      snippet = doc.content.slice(start, end).replace(/\s+/g, " ").trim();
      if (start > 0) snippet = `...${snippet}`;
      if (end < doc.content.length) snippet = `${snippet}...`;
    }
    scored.push({ doc, score, snippet });
  }

  return scored
    .sort((a, b) => b.score - a.score || a.doc.slug.localeCompare(b.doc.slug))
    .slice(0, limit)
    .map(({ doc, score, snippet }) => ({
      slug: doc.slug,
      title: doc.title,
      score,
      snippet,
    }));
}

function buildCliMcpTools(): McpToolDefinition<void>[] {
  return [
    {
      name: "docs_list",
      description: "List all bundled Sumi documentation guides (themes, Liquid templates, CLI, self-hosting, social).",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, idempotentHint: true },
      handler: async () =>
        mcpJson(
          EMBEDDED_DOCS.map((d) => ({
            slug: d.slug,
            title: d.title,
            summary: d.summary,
          }))
        ),
    },
    {
      name: "docs_search",
      description: "Search Sumi documentation guides by keyword or topic (e.g. 'theme.json', 'liquid', 'backups', 'bluesky').",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Keywords or phrase to search for." },
          limit: { type: "number", description: "Max results (1-15). Defaults to 6." },
        },
        required: ["query"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
      handler: async (args) => {
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) return mcpText("query is required.", true);
        const limit = Math.max(1, Math.min(15, typeof args.limit === "number" ? Math.floor(args.limit) : 6));
        const matches = searchEmbeddedDocs(query, limit);
        return mcpJson({ query, matches });
      },
    },
    {
      name: "docs_read",
      description: "Read the full Markdown text of a bundled Sumi documentation guide by slug (e.g. 'start/themes').",
      inputSchema: {
        type: "object",
        properties: {
          slug: { type: "string", description: "Guide slug from docs_list or docs_search (without .md)." },
        },
        required: ["slug"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
      handler: async (args) => {
        const rawSlug = typeof args.slug === "string" ? args.slug.trim().replace(/^docs\//, "").replace(/\.md$/, "") : "";
        const doc = EMBEDDED_DOCS.find((d) => d.slug === rawSlug);
        if (!doc) {
          return mcpText(
            `Unknown doc '${rawSlug}'. Available slugs: ${EMBEDDED_DOCS.map((d) => d.slug).join(", ")}`,
            true
          );
        }
        return mcpText(doc.content);
      },
    },
    {
      name: "theme_init",
      description: "Scaffold a new custom Sumi LiquidJS theme folder on disk starting from the Editorial or Minimal base.",
      inputSchema: {
        type: "object",
        properties: {
          dir: { type: "string", description: "Target directory path for the new theme." },
          from: {
            type: "string",
            enum: ["editorial", "minimal", "broadsheet", "folio", "notebook", "terminal", "nocturne", "zine"],
            description: "Starter built-in theme to copy from. Defaults to 'editorial'.",
          },
          name: { type: "string", description: "Human-readable theme name." },
        },
        required: ["dir"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      handler: async (args) => {
        const dir = typeof args.dir === "string" ? args.dir.trim() : "";
        if (!dir) return mcpText("dir is required.", true);
        const safeDir = resolveSafeWorkingDir(dir);
        const from = typeof args.from === "string" ? args.from : "editorial";
        const name = typeof args.name === "string" ? args.name.trim() : undefined;
        const result = await scaffoldLocalTheme(safeDir, { from, name });
        return mcpJson(result);
      },
    },
    {
      name: "theme_check",
      description:
        "Validate a local Sumi theme directory: checks theme.json, parses every .liquid template and renders all major routes against a seeded dummy site.",
      inputSchema: {
        type: "object",
        properties: {
          dir: { type: "string", description: "Path to the local theme directory. Defaults to '.'." },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
      handler: async (args) => {
        const dir = typeof args.dir === "string" && args.dir.trim() ? args.dir.trim() : ".";
        const safeDir = resolveSafeWorkingDir(dir);
        const result = await checkLocalTheme(safeDir);
        return mcpJson(result, !result.ok);
      },
    },
    {
      name: "theme_push",
      description:
        "Upload a local custom theme directory to a connected Sumi site (requires prior `sumi login` or SUMI_SITE/SUMI_TOKEN).",
      inputSchema: {
        type: "object",
        properties: {
          dir: { type: "string", description: "Path to the local theme directory. Defaults to '.'." },
          activate: { type: "boolean", description: "If true, immediately switch the remote site to this theme." },
          site: { type: "string", description: "Optional saved site alias or URL (overrides active profile)." },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      handler: async (args) => {
        const dir = typeof args.dir === "string" && args.dir.trim() ? args.dir.trim() : ".";
        const safeDir = resolveSafeWorkingDir(dir);
        const flags: Record<string, string | boolean> = {};
        if (typeof args.site === "string" && args.site.trim()) flags.site = args.site.trim();
        const target = await resolveSiteTarget(flags);
        const client = new SumiRemoteClient(target);
        const bundle = await loadLocalThemeDir(safeDir);

        await client.json(`/api/v1/themes/${encodeURIComponent(bundle.id)}`, {
          method: "PUT",
          body: JSON.stringify({
            name: bundle.name,
            manifest: bundle.manifest,
            files: bundle.files,
          }),
        });

        const activated = args.activate === true;
        if (activated) {
          await client.json("/api/v1/site", {
            method: "PATCH",
            body: JSON.stringify({ themeId: bundle.id }),
          });
        }

        return mcpJson({
          ok: true,
          siteUrl: target.url,
          themeId: bundle.id,
          name: bundle.name,
          fileCount: Object.keys(bundle.files).length,
          activated,
        });
      },
    },
  ];
}

function buildCliMcpResources(): McpResourceDefinition<void>[] {
  return EMBEDDED_DOCS.map((doc) => ({
    uri: `sumi://docs/${doc.slug}`,
    name: doc.title,
    description: doc.summary,
    mimeType: "text/markdown; charset=utf-8",
    read: async () => ({
      mimeType: "text/markdown; charset=utf-8",
      text: doc.content,
    }),
  }));
}

export function createCliMcpServer(): McpServer<void> {
  return new McpServer<void>({
    name: "sumi-cli",
    version: SUMI_VERSION,
    instructions:
      "Sumi local developer MCP server. Use docs_list, docs_search and docs_read for Sumi documentation and LiquidJS theme guidance, and theme_init / theme_check / theme_push to scaffold, validate and upload custom themes.",
    tools: buildCliMcpTools(),
    resources: buildCliMcpResources(),
  });
}

export async function cmdMcp(flags: Record<string, string | boolean>): Promise<void> {
  if (flags["print-config"]) {
    const snippet = {
      mcpServers: {
        sumi: {
          command: "sumi",
          args: ["mcp"],
        },
      },
    };
    console.log("Local CLI MCP (docs and theme development):\n");
    console.log(JSON.stringify(snippet, null, 2));
    console.log("\nRemote site MCP (for Claude.ai, ChatGPT, Cursor or Antigravity):");
    console.log("  URL: https://<your-site-domain>/mcp");
    console.log("  Auth: OAuth 2.1 (automatic sign-in with your passkey/password) or Bearer token");
    return;
  }

  const server = createCliMcpServer();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      const errResp = {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      };
      process.stdout.write(`${JSON.stringify(errResp)}\n`);
      continue;
    }

    if (Array.isArray(parsed)) {
      const results = [];
      for (const item of parsed) {
        const res = await server.handleMessage(item, undefined);
        if (res !== null) results.push(res);
      }
      if (results.length > 0) {
        process.stdout.write(`${JSON.stringify(results)}\n`);
      }
      continue;
    }

    const res = await server.handleMessage(parsed, undefined);
    if (res !== null) {
      process.stdout.write(`${JSON.stringify(res)}\n`);
    }
  }
}
