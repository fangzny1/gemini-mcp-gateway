import {
  MCP_TOOLS,
  assessCommandRisk,
  type Workspace
} from "@gemini-mcp/shared";
import { constantTimeEquals } from "./auth.js";
import type { Env } from "./env.js";
import { buildWwwAuthenticateHeader, getPublicOrigin, verifyOAuthAccessToken } from "./oauth.js";
import type { RelayHub } from "./relay-hub.js";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);

function jsonRpcOk(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) }
  };
}

type McpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "audio"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; mimeType: string; blob: string } };

interface McpToolCallResult {
  content: McpContentBlock[];
  isError?: boolean;
}

function toFileUri(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const prefixed = normalized.startsWith("/") ? normalized : `/${normalized}`;
  return encodeURI(`file://${prefixed}`);
}

function mcpTextResult(payload: unknown, isError = false): McpToolCallResult {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  return {
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {})
  };
}

function mcpToolResult(payload: unknown): McpToolCallResult {
  if (payload && typeof payload === "object") {
    const rec = payload as Record<string, unknown>;
    if (
      rec.encoding === "base64" &&
      typeof rec.data === "string" &&
      typeof rec.mimeType === "string" &&
      (rec.mediaType === "image" || rec.mediaType === "audio" || rec.mediaType === "resource")
    ) {
      const pathStr = typeof rec.path === "string" ? rec.path : "file";
      const sizeBytes = typeof rec.sizeBytes === "number" ? rec.sizeBytes : undefined;
      const metaText: McpContentBlock = {
        type: "text",
        text: JSON.stringify({
          path: pathStr,
          mediaType: rec.mediaType,
          mimeType: rec.mimeType,
          ...(sizeBytes !== undefined ? { sizeBytes } : {})
        })
      };
      if (rec.mediaType === "image") {
        return {
          content: [metaText, { type: "image", data: rec.data, mimeType: rec.mimeType }]
        };
      }
      if (rec.mediaType === "audio") {
        return {
          content: [metaText, { type: "audio", data: rec.data, mimeType: rec.mimeType }]
        };
      }
      return {
        content: [
          metaText,
          {
            type: "resource",
            resource: {
              uri: toFileUri(pathStr),
              mimeType: rec.mimeType,
              blob: rec.data
            }
          }
        ]
      };
    }
  }
  return mcpTextResult(payload);
}

function extractGatewayToken(request: Request, headerName: string): string | null {
  const auth = request.headers.get("Authorization");
  if (auth) {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  const custom = request.headers.get(headerName);
  if (custom && custom.trim().length > 0) {
    return custom.trim();
  }
  const apiKey = request.headers.get("X-API-Key");
  if (apiKey && apiKey.trim().length > 0) {
    return apiKey.trim();
  }
  return null;
}

function resolveCommandWorkspaceAndCwd(
  workspaces: Workspace[],
  cwdArg: unknown,
  workspaceArg: unknown
): { cwd: string; workspace: Workspace | null } {
  const enabledWorkspaces = workspaces.filter((w) => w.enabled);
  let matchedWorkspace: Workspace | null = null;

  if (typeof workspaceArg === "string" && workspaceArg.trim().length > 0) {
    const needle = workspaceArg.trim();
    matchedWorkspace =
      enabledWorkspaces.find((w) => w.id === needle || w.name === needle || w.path === needle) ?? null;
    if (!matchedWorkspace) {
      throw new Error(`Enabled workspace '${needle}' not found`);
    }
  }

  const rawCwd = typeof cwdArg === "string" ? cwdArg.trim() : "";

  if (rawCwd.length > 0) {
    if (!matchedWorkspace) {
      matchedWorkspace =
        enabledWorkspaces.find(
          (w) => rawCwd === w.path || rawCwd.startsWith(`${w.path}/`)
        ) ?? null;
    }
    if (rawCwd.startsWith("/")) {
      if (!matchedWorkspace) {
        throw new Error(
          `Path '${rawCwd}' is outside all enabled workspaces. Call list_workspaces first.`
        );
      }
      return { cwd: rawCwd, workspace: matchedWorkspace };
    }
    if (!matchedWorkspace) {
      if (enabledWorkspaces.length === 1) {
        matchedWorkspace = enabledWorkspaces[0]!;
      } else {
        throw new Error("Relative cwd requires 'workspace' parameter when multiple workspaces exist");
      }
    }
    const cleanedRel = rawCwd.replace(/^\.\/+/, "");
    const resolved = cleanedRel ? `${matchedWorkspace.path}/${cleanedRel}` : matchedWorkspace.path;
    return { cwd: resolved, workspace: matchedWorkspace };
  }

  if (matchedWorkspace) {
    return { cwd: matchedWorkspace.path, workspace: matchedWorkspace };
  }
  if (enabledWorkspaces.length === 1) {
    const only = enabledWorkspaces[0]!;
    return { cwd: only.path, workspace: only };
  }
  throw new Error(
    "Missing 'cwd' or 'workspace'. Call list_workspaces first to see available workspace paths."
  );
}

async function handleToolCall(
  hub: DurableObjectStub<RelayHub>,
  name: string,
  args: Record<string, unknown>
): Promise<McpToolCallResult> {
  if (name === "list_workspaces") {
    const workspaces = await hub.listWorkspaces();
    return mcpTextResult({ workspaces });
  }

  if (name === "reject_command") {
    const approvalId = typeof args.approval_id === "string" ? args.approval_id.trim() : "";
    if (!approvalId) {
      return mcpTextResult({ error: "Missing required parameter: approval_id" }, true);
    }
    const reason = typeof args.reason === "string" ? args.reason : undefined;
    const updated = await hub.resolvePendingCommand(approvalId, "reject", reason);
    if (!updated) {
      return mcpTextResult({ error: `Approval ID '${approvalId}' not found` }, true);
    }
    return mcpTextResult({
      status: "REJECTED",
      approval_id: updated.id,
      command: updated.command,
      message: "Command execution cancelled as requested by user."
    });
  }

  if (name === "run_command") {
    const command = typeof args.command === "string" ? args.command : "";
    if (!command.trim()) {
      return mcpTextResult({ error: "Missing required parameter: command" }, true);
    }

    const [settings, workspaces] = await Promise.all([
      hub.getSettings(false),
      hub.listWorkspaces()
    ]);

    let resolved: { cwd: string; workspace: Workspace | null };
    try {
      resolved = resolveCommandWorkspaceAndCwd(workspaces, args.cwd, args.workspace);
    } catch (err) {
      return mcpTextResult(
        { error: err instanceof Error ? err.message : String(err) },
        true
      );
    }

    const assessment = assessCommandRisk(command, args.risk_level, args.risk_reason);

    if (settings.executionMode === "bypass") {
      const record = await hub.runAndRecordCommand({
        workspaceId: resolved.workspace?.id ?? null,
        workspaceName: resolved.workspace?.name ?? null,
        command,
        cwd: resolved.cwd,
        mode: "bypass",
        modelRisk: assessment.modelRisk,
        effectiveRisk: assessment.effectiveRisk,
        riskReason: assessment.reason,
        approvalStatus: "bypassed"
      });
      return mcpTextResult(
        {
          status: record.status,
          command_id: record.id,
          cwd: record.cwd,
          exit_code: record.exitCode,
          duration_ms: record.durationMs,
          stdout: record.stdout,
          stderr: record.stderr
        },
        record.exitCode !== 0
      );
    }

    // Auto mode: safe executes immediately; moderate/high requires user approval
    if (assessment.effectiveRisk === "safe") {
      const record = await hub.runAndRecordCommand({
        workspaceId: resolved.workspace?.id ?? null,
        workspaceName: resolved.workspace?.name ?? null,
        command,
        cwd: resolved.cwd,
        mode: "auto",
        modelRisk: assessment.modelRisk,
        effectiveRisk: assessment.effectiveRisk,
        riskReason: assessment.reason,
        approvalStatus: "auto_approved"
      });
      return mcpTextResult(
        {
          status: record.status,
          command_id: record.id,
          cwd: record.cwd,
          exit_code: record.exitCode,
          duration_ms: record.durationMs,
          stdout: record.stdout,
          stderr: record.stderr
        },
        record.exitCode !== 0
      );
    }

    // Moderate or High risk in Auto mode
    const userApproved = args.user_approved === true;
    const approvalId = typeof args.approval_id === "string" ? args.approval_id.trim() : "";

    if (userApproved && approvalId) {
      const pending = await hub.getCommandById(approvalId);
      if (!pending) {
        return mcpTextResult({ error: `Invalid approval_id '${approvalId}'` }, true);
      }
      if (pending.command !== command || pending.cwd !== resolved.cwd) {
        return mcpTextResult(
          {
            error:
              "Approval mismatch: command or cwd differs from the pending approval request. Request a fresh approval."
          },
          true
        );
      }
      if (pending.status === "rejected") {
        return mcpTextResult(
          { status: "REJECTED", error: "This command was already rejected by the user." },
          true
        );
      }
      if (pending.status !== "pending_approval") {
        return mcpTextResult(
          {
            status: pending.status,
            command_id: pending.id,
            cwd: pending.cwd,
            exit_code: pending.exitCode,
            duration_ms: pending.durationMs,
            stdout: pending.stdout,
            stderr: pending.stderr
          },
          pending.exitCode !== 0
        );
      }

      const executed = await hub.resolvePendingCommand(approvalId, "allow");
      if (!executed) {
        return mcpTextResult({ error: "Failed to execute approved command" }, true);
      }
      return mcpTextResult(
        {
          status: executed.status,
          command_id: executed.id,
          cwd: executed.cwd,
          exit_code: executed.exitCode,
          duration_ms: executed.durationMs,
          stdout: executed.stdout,
          stderr: executed.stderr
        },
        executed.exitCode !== 0
      );
    }

    // Create a pending approval record and ask Gemini to prompt the user
    const pending = await hub.createPendingCommand({
      workspaceId: resolved.workspace?.id ?? null,
      workspaceName: resolved.workspace?.name ?? null,
      command,
      cwd: resolved.cwd,
      mode: "auto",
      modelRisk: assessment.modelRisk,
      effectiveRisk: assessment.effectiveRisk,
      riskReason: assessment.reason
    });

    return mcpTextResult({
      status: "APPROVAL_REQUIRED",
      approval_id: pending.id,
      command: pending.command,
      cwd: pending.cwd,
      effective_risk: pending.effectiveRisk,
      escalated_by_policy: assessment.escalated,
      risk_reason: pending.riskReason,
      instruction_to_assistant:
        `STOP and ask the user in the chat before running this command. Show the command (${pending.command}), working directory (${pending.cwd}), risk level (${pending.effectiveRisk}), and reason (${pending.riskReason}). Ask the user to reply "允许" (Allow) or "拒绝" (Reject). Only if the user replies "允许", call run_command again with the exact same command, cwd, user_approved=true, and approval_id="${pending.id}". If the user replies "拒绝", call reject_command with approval_id="${pending.id}".`
    });
  }

  // Forward all other workspace/file/git/system tools to the connected local client
  const knownRemoteTools = new Set([
    "list_dir",
    "find_files",
    "read_file",
    "write_file",
    "edit_file",
    "delete_file",
    "grep_search",
    "git_status",
    "git_diff",
    "get_system_info"
  ]);

  if (!knownRemoteTools.has(name)) {
    throw new Error(`Unknown MCP tool: ${name}`);
  }

  const result = await hub.executeRemoteTool(name, args);
  return mcpToolResult(result);
}

async function processSingleRpc(
  hub: DurableObjectStub<RelayHub>,
  req: JsonRpcRequest
): Promise<{ response: JsonRpcResponse | null; sessionId?: string }> {
  const id = req.id ?? null;
  const method = req.method;

  if (!method || typeof method !== "string") {
    return { response: jsonRpcError(id, -32600, "Invalid JSON-RPC Request") };
  }

  // Notifications have no id and expect no JSON-RPC response
  if (req.id === undefined && method.startsWith("notifications/")) {
    return { response: null };
  }

  switch (method) {
    case "initialize": {
      const requestedVersion =
        typeof req.params?.protocolVersion === "string" ? req.params.protocolVersion : "";
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : "2025-11-25";
      const sessionId = crypto.randomUUID();
      return {
        sessionId,
        response: jsonRpcOk(id, {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
            prompts: { listChanged: false }
          },
          serverInfo: {
            name: "gemini-mcp-gateway",
            version: "1.0.0"
          },
          instructions:
            "Remote local-machine coding harness connected via WebSocket Relay. Always call list_workspaces first to inspect registered local workspace paths. In 'auto' mode, evaluate command risk honestly and ask the user to reply '允许' or '拒绝' whenever run_command returns APPROVAL_REQUIRED."
        })
      };
    }

    case "ping": {
      return { response: jsonRpcOk(id, {}) };
    }

    case "tools/list": {
      return { response: jsonRpcOk(id, { tools: MCP_TOOLS }) };
    }

    case "tools/call": {
      const toolName = typeof req.params?.name === "string" ? req.params.name : "";
      const toolArgs =
        req.params?.arguments && typeof req.params.arguments === "object"
          ? (req.params.arguments as Record<string, unknown>)
          : {};
      if (!toolName) {
        return { response: jsonRpcError(id, -32602, "Missing tool name in params.name") };
      }
      try {
        const result = await handleToolCall(hub, toolName, toolArgs);
        return { response: jsonRpcOk(id, result) };
      } catch (err) {
        return {
          response: jsonRpcOk(
            id,
            mcpTextResult(
              { error: err instanceof Error ? err.message : String(err) },
              true
            )
          )
        };
      }
    }

    case "resources/list": {
      return {
        response: jsonRpcOk(id, {
          resources: [
            {
              uri: "gemini-mcp://workspaces",
              name: "Registered Workspaces",
              description: "Current local workspaces and execution mode status",
              mimeType: "application/json"
            }
          ]
        })
      };
    }

    case "resources/read": {
      const uri = typeof req.params?.uri === "string" ? req.params.uri : "";
      if (uri === "gemini-mcp://workspaces") {
        const [workspaces, status] = await Promise.all([hub.listWorkspaces(), hub.getStatus()]);
        return {
          response: jsonRpcOk(id, {
            contents: [
              {
                uri,
                mimeType: "application/json",
                text: JSON.stringify({ status, workspaces }, null, 2)
              }
            ]
          })
        };
      }
      return { response: jsonRpcError(id, -32602, `Unknown resource URI: ${uri}`) };
    }

    case "prompts/list": {
      return {
        response: jsonRpcOk(id, {
          prompts: [
            {
              name: "coding-harness",
              description: "Standard workflow for exploring, editing, and safely executing commands in local workspaces."
            }
          ]
        })
      };
    }

    case "prompts/get": {
      const promptName = typeof req.params?.name === "string" ? req.params.name : "";
      if (promptName === "coding-harness") {
        return {
          response: jsonRpcOk(id, {
            description: "Local workspace coding harness instructions",
            messages: [
              {
                role: "user",
                content: {
                  type: "text",
                  text: "First call list_workspaces to discover allowed directories. Use read_file, grep_search, write_file, and edit_file for code changes, and run_command with accurate risk_level assessment."
                }
              }
            ]
          })
        };
      }
      return { response: jsonRpcError(id, -32602, `Unknown prompt: ${promptName}`) };
    }

    default: {
      return { response: jsonRpcError(id, -32601, `Method not found: ${method}`) };
    }
  }
}

export async function handleMcpRequest(
  request: Request,
  hub: DurableObjectStub<RelayHub>,
  corsHeaders: HeadersInit,
  env: Env,
  deviceId: string
): Promise<Response> {
  const secrets = await hub.getAuthSecrets();
  const presentedToken = extractGatewayToken(request, secrets.gatewayHeaderName);
  const url = new URL(request.url);
  const origin = getPublicOrigin(request, url);
  const unauthHeaders: HeadersInit = {
    ...corsHeaders,
    "WWW-Authenticate": buildWwwAuthenticateHeader(origin, deviceId)
  };

  if (!presentedToken || !secrets.gatewayToken) {
    return Response.json(
      { error: "Unauthorized: missing Gateway token" },
      { status: 401, headers: unauthHeaders }
    );
  }

  let valid = await constantTimeEquals(presentedToken, secrets.gatewayToken);
  if (!valid) {
    valid = await verifyOAuthAccessToken(presentedToken, deviceId, secrets.gatewayToken, env);
  }
  if (!valid) {
    return Response.json(
      { error: "Unauthorized: invalid Gateway token" },
      { status: 401, headers: unauthHeaders }
    );
  }

  if (request.method === "GET") {
    const accept = request.headers.get("Accept") ?? "";
    if (!accept.includes("text/event-stream")) {
      return new Response("Method Not Allowed (use POST for JSON-RPC or Accept: text/event-stream)", {
        status: 405,
        headers: corsHeaders
      });
    }

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(": connected to gemini-mcp-gateway\n\n"));
        const timer = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
          } catch {
            clearInterval(timer);
          }
        }, 25_000);
        request.signal.addEventListener("abort", () => {
          clearInterval(timer);
          try {
            controller.close();
          } catch {
            // ignore
          }
        });
      }
    });

    return new Response(stream, {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive"
      }
    });
  }

  if (request.method === "DELETE") {
    return Response.json({ ok: true }, { status: 200, headers: corsHeaders });
  }

  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: corsHeaders });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json(
      jsonRpcError(null, -32700, "Parse error: invalid JSON"),
      { status: 400, headers: corsHeaders }
    );
  }

  const incomingSession = request.headers.get("Mcp-Session-Id");

  if (Array.isArray(body)) {
    const responses: JsonRpcResponse[] = [];
    let newSessionId: string | undefined;
    for (const item of body) {
      if (!item || typeof item !== "object") {
        responses.push(jsonRpcError(null, -32600, "Invalid Request"));
        continue;
      }
      const res = await processSingleRpc(hub, item as JsonRpcRequest);
      if (res.sessionId) {
        newSessionId = res.sessionId;
      }
      if (res.response) {
        responses.push(res.response);
      }
    }
    if (responses.length === 0) {
      return new Response(null, { status: 202, headers: corsHeaders });
    }
    const headers = new Headers(corsHeaders);
    headers.set("Content-Type", "application/json");
    if (newSessionId || incomingSession) {
      headers.set("Mcp-Session-Id", newSessionId ?? incomingSession!);
    }
    return new Response(JSON.stringify(responses), { status: 200, headers });
  }

  if (!body || typeof body !== "object") {
    return Response.json(
      jsonRpcError(null, -32600, "Invalid Request"),
      { status: 400, headers: corsHeaders }
    );
  }

  const single = await processSingleRpc(hub, body as JsonRpcRequest);
  if (!single.response) {
    const headers = new Headers(corsHeaders);
    if (incomingSession) {
      headers.set("Mcp-Session-Id", incomingSession);
    }
    return new Response(null, { status: 202, headers });
  }

  const headers = new Headers(corsHeaders);
  headers.set("Content-Type", "application/json");
  if (single.sessionId || incomingSession) {
    headers.set("Mcp-Session-Id", single.sessionId ?? incomingSession!);
  }
  return new Response(JSON.stringify(single.response), { status: 200, headers });
}
