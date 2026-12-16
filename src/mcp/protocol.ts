/**
 * Minimal, zero-dependency Model Context Protocol (MCP) JSON-RPC 2.0 server core.
 * Shared between the backend Streamable HTTP endpoint (/mcp) and the local CLI
 * stdio server (`sumi mcp`).
 */

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcSuccess {
  jsonrpc: "2.0";
  id: string | number | null;
  result: unknown;
}

export interface JsonRpcError {
  jsonrpc: "2.0";
  id: string | number | null;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcError;

export interface McpToolInputSchema {
  type: "object";
  properties: Record<string, Record<string, unknown>>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

export interface McpToolDefinition<Ctx = unknown> {
  name: string;
  description: string;
  inputSchema: McpToolInputSchema;
  annotations?: McpToolAnnotations;
  handler: (args: Record<string, unknown>, ctx: Ctx) => Promise<McpToolResult | unknown>;
}

export interface McpResourceDefinition<Ctx = unknown> {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
  read: (ctx: Ctx) => Promise<{ text: string; mimeType?: string }>;
}

export interface McpServerConfig<Ctx = unknown> {
  name: string;
  version: string;
  instructions?: string;
  tools: McpToolDefinition<Ctx>[];
  resources?: McpResourceDefinition<Ctx>[];
}

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);
export const DEFAULT_MCP_PROTOCOL_VERSION = "2025-03-26";

export function mcpText(text: string, isError = false): McpToolResult {
  return isError ? { content: [{ type: "text", text }], isError: true } : { content: [{ type: "text", text }] };
}

export function mcpJson(data: unknown, isError = false): McpToolResult {
  return mcpText(JSON.stringify(data, null, 2), isError);
}

function isMcpToolResult(value: unknown): value is McpToolResult {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return Array.isArray(candidate.content);
}

function rpcError(id: string | number | null, code: number, message: string, data?: unknown): JsonRpcError {
  return {
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

export class McpServer<Ctx = unknown> {
  private readonly toolsByName = new Map<string, McpToolDefinition<Ctx>>();
  private readonly resourcesByUri = new Map<string, McpResourceDefinition<Ctx>>();

  constructor(private readonly config: McpServerConfig<Ctx>) {
    for (const tool of config.tools) {
      this.toolsByName.set(tool.name, tool);
    }
    for (const resource of config.resources ?? []) {
      this.resourcesByUri.set(resource.uri, resource);
    }
  }

  /**
   * Handles a single JSON-RPC message. Returns `null` for notifications (no `id`).
   */
  async handleMessage(raw: unknown, ctx: Ctx): Promise<JsonRpcResponse | null> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return rpcError(null, -32600, "Invalid Request");
    }

    const req = raw as Partial<JsonRpcRequest>;
    const hasId = req.id !== undefined;
    const id = req.id ?? null;

    if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
      return rpcError(id, -32600, "Invalid JSON-RPC 2.0 request");
    }

    // Notifications (no id) require no response
    if (!hasId) {
      return null;
    }

    const params = req.params && typeof req.params === "object" ? req.params : {};

    switch (req.method) {
      case "initialize": {
        const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : undefined;
        const protocolVersion =
          requested && SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : DEFAULT_MCP_PROTOCOL_VERSION;
        const capabilities: Record<string, unknown> = {
          tools: { listChanged: false },
        };
        if (this.resourcesByUri.size > 0) {
          capabilities.resources = { listChanged: false };
        }
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities,
            serverInfo: {
              name: this.config.name,
              version: this.config.version,
            },
            ...(this.config.instructions ? { instructions: this.config.instructions } : {}),
          },
        };
      }

      case "ping": {
        return { jsonrpc: "2.0", id, result: {} };
      }

      case "tools/list": {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            tools: this.config.tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
              ...(tool.annotations ? { annotations: tool.annotations } : {}),
            })),
          },
        };
      }

      case "tools/call": {
        const name = typeof params.name === "string" ? params.name : "";
        const tool = this.toolsByName.get(name);
        if (!tool) {
          return rpcError(id, -32602, `Unknown tool '${name}'.`);
        }
        const args =
          params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};
        try {
          const out = await tool.handler(args, ctx);
          const result = isMcpToolResult(out) ? out : mcpJson(out);
          return { jsonrpc: "2.0", id, result };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return { jsonrpc: "2.0", id, result: mcpText(message, true) };
        }
      }

      case "resources/list": {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            resources: (this.config.resources ?? []).map((r) => ({
              uri: r.uri,
              name: r.name,
              ...(r.description ? { description: r.description } : {}),
              ...(r.mimeType ? { mimeType: r.mimeType } : {}),
            })),
          },
        };
      }

      case "resources/read": {
        const uri = typeof params.uri === "string" ? params.uri : "";
        const resource = this.resourcesByUri.get(uri);
        if (!resource) {
          return rpcError(id, -32002, `Resource not found: ${uri}`);
        }
        try {
          const content = await resource.read(ctx);
          return {
            jsonrpc: "2.0",
            id,
            result: {
              contents: [
                {
                  uri: resource.uri,
                  mimeType: content.mimeType ?? resource.mimeType ?? "text/plain; charset=utf-8",
                  text: content.text,
                },
              ],
            },
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return rpcError(id, -32603, message);
        }
      }

      default:
        return rpcError(id, -32601, `Method not found: ${req.method}`);
    }
  }
}
