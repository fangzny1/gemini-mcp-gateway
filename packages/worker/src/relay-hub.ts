import { DurableObject } from "cloudflare:workers";
import type {
  ActivityRecord,
  ClientHelloPayload,
  ClientInfo,
  CommandRecord,
  CommandStatus,
  DeviceAssignedPayload,
  DiffRecord,
  ExecutionMode,
  PublicSettings,
  RiskLevel,
  SystemStatus,
  ToolRequestPayload,
  ToolResponsePayload,
  UiEvent,
  Workspace,
  WsClientMessage
} from "@gemini-mcp/shared";
import { generateToken, maskToken } from "./auth.js";
import type { Env } from "./env.js";

interface SettingRow extends Record<string, SqlStorageValue> {
  key: string;
  value: string;
}

interface WorkspaceRow extends Record<string, SqlStorageValue> {
  id: string;
  name: string;
  path: string;
  description: string;
  enabled: number;
  created_at: number;
  last_verified_at: number | null;
  exists_on_client: number | null;
  git_branch: string | null;
}

interface DiffRow extends Record<string, SqlStorageValue> {
  id: string;
  workspace_id: string | null;
  workspace_name: string | null;
  file_path: string;
  operation: string;
  diff_text: string;
  additions: number;
  deletions: number;
  summary: string;
  created_at: number;
}

interface CommandRow extends Record<string, SqlStorageValue> {
  id: string;
  workspace_id: string | null;
  workspace_name: string | null;
  command: string;
  cwd: string;
  mode: string;
  model_risk: string;
  effective_risk: string;
  risk_reason: string;
  status: string;
  exit_code: number | null;
  stdout: string;
  stderr: string;
  duration_ms: number | null;
  created_at: number;
  resolved_at: number | null;
}

interface ActivityRow extends Record<string, SqlStorageValue> {
  id: string;
  type: string;
  title: string;
  detail: string;
  status: string;
  created_at: number;
}

interface PendingCall {
  resolve: (value: ToolResponsePayload) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const MAX_OUTPUT_CHARS = 32_000;

function truncateOutput(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) {
    return text;
  }
  return `${text.slice(0, MAX_OUTPUT_CHARS)}\n... [truncated ${text.length - MAX_OUTPUT_CHARS} chars]`;
}

function mapWorkspaceRow(row: WorkspaceRow): Workspace {
  return {
    id: row.id,
    name: row.name,
    path: row.path,
    description: row.description,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    lastVerifiedAt: row.last_verified_at,
    existsOnClient: row.exists_on_client === null ? null : row.exists_on_client === 1,
    gitBranch: row.git_branch
  };
}

function mapDiffRow(row: DiffRow): DiffRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    workspaceName: row.workspace_name,
    filePath: row.file_path,
    operation: row.operation as DiffRecord["operation"],
    diffText: row.diff_text,
    additions: row.additions,
    deletions: row.deletions,
    summary: row.summary,
    createdAt: row.created_at
  };
}

function mapCommandRow(row: CommandRow): CommandRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    workspaceName: row.workspace_name,
    command: row.command,
    cwd: row.cwd,
    mode: row.mode as ExecutionMode,
    modelRisk: row.model_risk as RiskLevel,
    effectiveRisk: row.effective_risk as RiskLevel,
    riskReason: row.risk_reason,
    status: row.status as CommandStatus,
    exitCode: row.exit_code,
    stdout: row.stdout,
    stderr: row.stderr,
    durationMs: row.duration_ms,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at
  };
}

function mapActivityRow(row: ActivityRow): ActivityRecord {
  return {
    id: row.id,
    type: row.type as ActivityRecord["type"],
    title: row.title,
    detail: row.detail,
    status: row.status as ActivityRecord["status"],
    createdAt: row.created_at
  };
}

export class RelayHub extends DurableObject<Env> {
  private pendingCalls = new Map<string, PendingCall>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.ctx.blockConcurrencyWhile(async () => {
      this.initSchema();
      this.seedDefaultSettings();
    });
  }

  private initSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        description TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        last_verified_at INTEGER,
        exists_on_client INTEGER,
        git_branch TEXT
      );

      CREATE TABLE IF NOT EXISTS diffs (
        id TEXT PRIMARY KEY,
        workspace_id TEXT,
        workspace_name TEXT,
        file_path TEXT NOT NULL,
        operation TEXT NOT NULL,
        diff_text TEXT NOT NULL,
        additions INTEGER NOT NULL DEFAULT 0,
        deletions INTEGER NOT NULL DEFAULT 0,
        summary TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS commands (
        id TEXT PRIMARY KEY,
        workspace_id TEXT,
        workspace_name TEXT,
        command TEXT NOT NULL,
        cwd TEXT NOT NULL,
        mode TEXT NOT NULL,
        model_risk TEXT NOT NULL,
        effective_risk TEXT NOT NULL,
        risk_reason TEXT NOT NULL,
        status TEXT NOT NULL,
        exit_code INTEGER,
        stdout TEXT NOT NULL DEFAULT '',
        stderr TEXT NOT NULL DEFAULT '',
        duration_ms INTEGER,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS activities (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        detail TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_diffs_created ON diffs(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_commands_created ON commands(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_activities_created ON activities(created_at DESC);
    `);
  }

  private getSetting(key: string): string | null {
    const rows = this.ctx.storage.sql
      .exec<SettingRow>("SELECT key, value FROM settings WHERE key = ?", key)
      .toArray();
    return rows[0]?.value ?? null;
  }

  private setSetting(key: string, value: string): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value
    );
  }

  private seedDefaultSettings(): void {
    if (!this.getSetting("executionMode")) {
      this.setSetting("executionMode", "auto");
    }
    if (!this.getSetting("gatewayHeaderName")) {
      this.setSetting("gatewayHeaderName", "X-Gateway-Token");
    }
    if (!this.getSetting("commandTimeoutMs")) {
      this.setSetting("commandTimeoutMs", "60000");
    }
    if (!this.getSetting("gatewayToken")) {
      this.setSetting("gatewayToken", generateToken("gmcp_"));
    }
    if (!this.getSetting("deviceId")) {
      this.setSetting("deviceId", "primary");
    }
  }

  private getResolvedDeviceId(overrideId?: string): string {
    if (overrideId && overrideId.trim().length > 0) {
      this.setSetting("deviceId", overrideId.trim());
      return overrideId.trim();
    }
    return this.getSetting("deviceId") ?? "primary";
  }

  private pushDeviceAssigned(ws: WebSocket, deviceName: string): void {
    const deviceId = this.getResolvedDeviceId();
    const origin = this.getSetting("publicOrigin") ?? "";
    const mcpUrl = origin ? `${origin}/mcp/${deviceId}` : `/mcp/${deviceId}`;
    const payload: DeviceAssignedPayload = {
      type: "device_assigned",
      deviceId,
      deviceName,
      mcpUrl,
      gatewayToken: this.getSetting("gatewayToken") ?? "",
      gatewayHeaderName: this.getSetting("gatewayHeaderName") ?? "X-Gateway-Token"
    };
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // ignore if socket closed
    }
  }

  private getActiveClientSocket(): WebSocket | null {
    const sockets = this.ctx.getWebSockets("client");
    if (sockets.length === 0) {
      return null;
    }
    return sockets[sockets.length - 1] ?? null;
  }

  private getActiveClientInfo(): ClientInfo | null {
    const ws = this.getActiveClientSocket();
    if (!ws) {
      return null;
    }
    try {
      const attachment = ws.deserializeAttachment() as ClientInfo | null;
      return attachment ?? null;
    } catch {
      return null;
    }
  }

  private broadcastUi(event: UiEvent): void {
    const payload = JSON.stringify(event);
    const uiSockets = this.ctx.getWebSockets("ui");
    for (const ws of uiSockets) {
      try {
        ws.send(payload);
      } catch {
        // Ignore broken UI sockets; webSocketClose/Error cleans them up.
      }
    }
  }

  private addActivity(
    type: ActivityRecord["type"],
    title: string,
    detail: string,
    status: ActivityRecord["status"] = "info"
  ): ActivityRecord {
    const record: ActivityRecord = {
      id: crypto.randomUUID(),
      type,
      title,
      detail,
      status,
      createdAt: Date.now()
    };
    this.ctx.storage.sql.exec(
      "INSERT INTO activities (id, type, title, detail, status, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      record.id,
      record.type,
      record.title,
      record.detail,
      record.status,
      record.createdAt
    );
    // Keep most recent 300 activity rows
    this.ctx.storage.sql.exec(
      "DELETE FROM activities WHERE id NOT IN (SELECT id FROM activities ORDER BY created_at DESC LIMIT 300)"
    );
    this.broadcastUi({ type: "activity_created", payload: record });
    return record;
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const upgradeHeader = request.headers.get("Upgrade");
    if (upgradeHeader?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const pair = new WebSocketPair();
    const [clientSocket, serverSocket] = Object.values(pair) as [WebSocket, WebSocket];

    const headerDeviceId = request.headers.get("X-Device-Id")?.trim();
    if (headerDeviceId) {
      this.setSetting("deviceId", headerDeviceId);
    }
    const headerOrigin = request.headers.get("X-Public-Origin")?.trim();
    if (headerOrigin) {
      this.setSetting("publicOrigin", headerOrigin);
    }

    if (url.pathname === "/ws/client") {
      const deviceId = this.getResolvedDeviceId(headerDeviceId);
      // Close stale client sockets for this device
      for (const existing of this.ctx.getWebSockets("client")) {
        try {
          existing.close(1000, "Replaced by newer client connection");
        } catch {
          // ignore
        }
      }
      const initialInfo: ClientInfo = {
        clientId: crypto.randomUUID(),
        deviceId,
        name: url.searchParams.get("name") || deviceId,
        hostname: "connecting...",
        platform: "unknown",
        arch: "unknown",
        nodeVersion: "unknown",
        pid: 0,
        connectedAt: Date.now(),
        lastSeenAt: Date.now()
      };
      serverSocket.serializeAttachment(initialInfo);
      this.ctx.acceptWebSocket(serverSocket, ["client"]);
      this.broadcastUi({ type: "status_changed", payload: await this.getStatus(deviceId) });
      return new Response(null, { status: 101, webSocket: clientSocket });
    }

    if (url.pathname === "/ws/ui") {
      const deviceId = this.getResolvedDeviceId(headerDeviceId);
      this.ctx.acceptWebSocket(serverSocket, ["ui"]);
      const snapshot = {
        status: await this.getStatus(deviceId),
        workspaces: await this.listWorkspaces(),
        diffs: await this.listDiffs(50),
        commands: await this.listCommands(50),
        activities: await this.listActivities(50)
      };
      serverSocket.send(JSON.stringify({ type: "snapshot", payload: snapshot } satisfies UiEvent));
      return new Response(null, { status: 101, webSocket: clientSocket });
    }

    return new Response("Not Found", { status: 404 });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const tags = this.ctx.getTags(ws);
    const text = typeof message === "string" ? message : new TextDecoder().decode(message);
    if (text === "ping") {
      ws.send("pong");
      return;
    }

    if (!tags.includes("client")) {
      return;
    }

    let parsed: WsClientMessage;
    try {
      parsed = JSON.parse(text) as WsClientMessage;
    } catch {
      return;
    }

    if (parsed.type === "client_hello") {
      const hello = parsed as ClientHelloPayload;
      const deviceId = this.getResolvedDeviceId(hello.deviceId || undefined);
      const existing = (ws.deserializeAttachment() as ClientInfo | null) ?? {
        clientId: crypto.randomUUID(),
        deviceId,
        name: deviceId,
        connectedAt: Date.now()
      };
      const updated: ClientInfo = {
        clientId: existing.clientId,
        deviceId,
        name: hello.name || existing.name || deviceId,
        hostname: hello.hostname || "unknown",
        platform: hello.platform || "unknown",
        arch: hello.arch || "unknown",
        nodeVersion: hello.nodeVersion || "unknown",
        pid: hello.pid || 0,
        connectedAt: existing.connectedAt,
        lastSeenAt: Date.now()
      };
      ws.serializeAttachment(updated);

      const registry = this.env.REGISTRY_HUB.getByName("global");
      await registry.upsertDevice({
        deviceId,
        name: updated.name,
        hostname: updated.hostname,
        platform: updated.platform,
        arch: updated.arch,
        nodeVersion: updated.nodeVersion,
        online: true,
        connectedAt: updated.connectedAt,
        lastSeenAt: updated.lastSeenAt
      });

      this.pushDeviceAssigned(ws, updated.name);
      this.addActivity("client", "Local client connected", `${updated.name} (${updated.hostname} · ${updated.platform})`, "success");
      this.broadcastUi({ type: "status_changed", payload: await this.getStatus(deviceId) });
      return;
    }

    if (parsed.type === "tool_response") {
      const pending = this.pendingCalls.get(parsed.requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingCalls.delete(parsed.requestId);
        pending.resolve(parsed);
      }
      // Update lastSeenAt
      const info = ws.deserializeAttachment() as ClientInfo | null;
      if (info) {
        info.lastSeenAt = Date.now();
        ws.serializeAttachment(info);
      }
    }
  }

  override async webSocketClose(ws: WebSocket, _code: number, _reason: string, _wasClean: boolean): Promise<void> {
    const tags = this.ctx.getTags(ws);
    if (tags.includes("client")) {
      const remaining = this.ctx.getWebSockets("client").filter((s) => s !== ws);
      if (remaining.length === 0) {
        const deviceId = this.getResolvedDeviceId();
        const registry = this.env.REGISTRY_HUB.getByName("global");
        await registry.markDeviceOffline(deviceId);
        for (const [reqId, pending] of this.pendingCalls.entries()) {
          clearTimeout(pending.timer);
          this.pendingCalls.delete(reqId);
          pending.reject(new Error("Local client disconnected while executing tool"));
        }
        this.addActivity("client", "Local client disconnected", "WebSocket connection closed", "warning");
        this.broadcastUi({ type: "status_changed", payload: await this.getStatus(deviceId) });
      }
    }
  }

  override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    const tags = this.ctx.getTags(ws);
    if (tags.includes("client")) {
      this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
    }
  }

  async getAuthSecrets(): Promise<{
    gatewayToken: string;
    gatewayHeaderName: string;
  }> {
    return {
      gatewayToken: this.getSetting("gatewayToken") ?? "",
      gatewayHeaderName: this.getSetting("gatewayHeaderName") ?? "X-Gateway-Token"
    };
  }

  async getSettings(includeSecrets = false, deviceIdOverride?: string): Promise<PublicSettings> {
    const deviceId = this.getResolvedDeviceId(deviceIdOverride);
    const gatewayToken = this.getSetting("gatewayToken") ?? "";
    const executionMode = (this.getSetting("executionMode") === "bypass" ? "bypass" : "auto") as ExecutionMode;
    const gatewayHeaderName = this.getSetting("gatewayHeaderName") ?? "X-Gateway-Token";
    const commandTimeoutMs = Number(this.getSetting("commandTimeoutMs") ?? "60000") || 60000;

    return {
      deviceId,
      executionMode,
      gatewayHeaderName,
      gatewayTokenPreview: maskToken(gatewayToken),
      ...(includeSecrets ? { gatewayTokenFull: gatewayToken } : {}),
      commandTimeoutMs
    };
  }

  async updateSettings(patch: {
    executionMode?: ExecutionMode;
    gatewayHeaderName?: string;
    commandTimeoutMs?: number;
    gatewayToken?: string;
  }): Promise<PublicSettings> {
    if (patch.executionMode === "auto" || patch.executionMode === "bypass") {
      this.setSetting("executionMode", patch.executionMode);
      this.addActivity(
        "settings",
        `Execution mode set to ${patch.executionMode}`,
        patch.executionMode === "auto"
          ? "Moderate/high-risk commands require user approval"
          : "All commands execute directly without approval prompts",
        patch.executionMode === "bypass" ? "warning" : "info"
      );
    }
    if (typeof patch.gatewayHeaderName === "string" && patch.gatewayHeaderName.trim().length > 0) {
      const cleaned = patch.gatewayHeaderName.trim().replace(/[^a-zA-Z0-9-_]/g, "");
      if (cleaned.length > 0) {
        this.setSetting("gatewayHeaderName", cleaned);
      }
    }
    if (typeof patch.commandTimeoutMs === "number" && Number.isFinite(patch.commandTimeoutMs)) {
      const clamped = Math.max(5000, Math.min(300000, Math.round(patch.commandTimeoutMs)));
      this.setSetting("commandTimeoutMs", String(clamped));
    }
    if (typeof patch.gatewayToken === "string" && patch.gatewayToken.trim().length > 0) {
      const nextToken = patch.gatewayToken.trim();
      if (nextToken.length < 6) {
        throw new Error("Device password / Gateway token must be at least 6 characters");
      }
      this.setSetting("gatewayToken", nextToken);
      this.addActivity("settings", "Device password updated", "Updated device MCP Gateway password", "warning");
      const activeWs = this.getActiveClientSocket();
      const activeInfo = this.getActiveClientInfo();
      if (activeWs && activeInfo) {
        this.pushDeviceAssigned(activeWs, activeInfo.name);
      }
    }

    const updated = await this.getSettings(true);
    this.broadcastUi({ type: "settings_updated", payload: await this.getSettings(false) });
    this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
    return updated;
  }

  async rotateGatewayToken(): Promise<PublicSettings> {
    this.setSetting("gatewayToken", generateToken("gmcp_"));
    this.addActivity("settings", "Device password rotated", "Previous device Gateway token revoked", "warning");
    const activeWs = this.getActiveClientSocket();
    const activeInfo = this.getActiveClientInfo();
    if (activeWs && activeInfo) {
      this.pushDeviceAssigned(activeWs, activeInfo.name);
    }
    const updated = await this.getSettings(true);
    this.broadcastUi({ type: "settings_updated", payload: await this.getSettings(false) });
    this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
    return updated;
  }

  async disconnectAllSockets(): Promise<void> {
    for (const ws of [...this.ctx.getWebSockets("client"), ...this.ctx.getWebSockets("ui")]) {
      try {
        ws.close(1000, "Device removed");
      } catch {
        // ignore
      }
    }
  }

  async getStatus(deviceIdOverride?: string): Promise<SystemStatus> {
    const deviceId = this.getResolvedDeviceId(deviceIdOverride);
    const client = this.getActiveClientInfo();
    const executionMode = (this.getSetting("executionMode") === "bypass" ? "bypass" : "auto") as ExecutionMode;
    const wsCount = this.ctx.storage.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM workspaces").one().c;
    const enabledWsCount = this.ctx.storage.sql
      .exec<{ c: number }>("SELECT COUNT(*) AS c FROM workspaces WHERE enabled = 1")
      .one().c;
    const pendingCount = this.ctx.storage.sql
      .exec<{ c: number }>("SELECT COUNT(*) AS c FROM commands WHERE status = 'pending_approval'")
      .one().c;
    const diffCount = this.ctx.storage.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM diffs").one().c;
    const cmdCount = this.ctx.storage.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM commands").one().c;

    return {
      deviceId,
      mcpPath: `/mcp/${deviceId}`,
      online: client !== null,
      client,
      executionMode,
      workspaceCount: wsCount,
      enabledWorkspaceCount: enabledWsCount,
      pendingApprovalCount: pendingCount,
      diffCount,
      commandCount: cmdCount
    };
  }

  async listWorkspaces(): Promise<Workspace[]> {
    const rows = this.ctx.storage.sql
      .exec<WorkspaceRow>("SELECT * FROM workspaces ORDER BY created_at ASC")
      .toArray();
    return rows.map(mapWorkspaceRow);
  }

  async addWorkspace(input: { name: string; path: string; description?: string }): Promise<Workspace> {
    const id = crypto.randomUUID();
    const cleanPath = input.path.trim().replace(/\/+$/, "") || "/";
    const cleanName = input.name.trim() || cleanPath.split("/").filter(Boolean).pop() || "workspace";
    const description = (input.description ?? "").trim();
    const now = Date.now();

    this.ctx.storage.sql.exec(
      `INSERT INTO workspaces (id, name, path, description, enabled, created_at)
       VALUES (?, ?, ?, ?, 1, ?)`,
      id,
      cleanName,
      cleanPath,
      description,
      now
    );

    const row = this.ctx.storage.sql.exec<WorkspaceRow>("SELECT * FROM workspaces WHERE id = ?", id).one();
    let workspace = mapWorkspaceRow(row);

    // Best-effort live verification if client is online
    if (this.getActiveClientSocket()) {
      try {
        workspace = await this.verifyWorkspace(id);
      } catch {
        // ignore verification failure
      }
    }

    this.addActivity("workspace", `Workspace added: ${workspace.name}`, workspace.path, "info");
    this.broadcastUi({ type: "workspace_updated", payload: await this.listWorkspaces() });
    this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
    return workspace;
  }

  async updateWorkspace(
    id: string,
    patch: { name?: string; path?: string; description?: string; enabled?: boolean }
  ): Promise<Workspace | null> {
    const existingRows = this.ctx.storage.sql
      .exec<WorkspaceRow>("SELECT * FROM workspaces WHERE id = ?", id)
      .toArray();
    const existing = existingRows[0];
    if (!existing) {
      return null;
    }

    const name = patch.name !== undefined ? patch.name.trim() : existing.name;
    const path = patch.path !== undefined ? patch.path.trim().replace(/\/+$/, "") || "/" : existing.path;
    const description = patch.description !== undefined ? patch.description.trim() : existing.description;
    const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled;

    this.ctx.storage.sql.exec(
      "UPDATE workspaces SET name = ?, path = ?, description = ?, enabled = ? WHERE id = ?",
      name,
      path,
      description,
      enabled,
      id
    );

    const updated = mapWorkspaceRow(
      this.ctx.storage.sql.exec<WorkspaceRow>("SELECT * FROM workspaces WHERE id = ?", id).one()
    );
    this.broadcastUi({ type: "workspace_updated", payload: await this.listWorkspaces() });
    this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
    return updated;
  }

  async deleteWorkspace(id: string): Promise<boolean> {
    const existing = this.ctx.storage.sql
      .exec<WorkspaceRow>("SELECT * FROM workspaces WHERE id = ?", id)
      .toArray()[0];
    if (!existing) {
      return false;
    }
    this.ctx.storage.sql.exec("DELETE FROM workspaces WHERE id = ?", id);
    this.addActivity("workspace", `Workspace removed: ${existing.name}`, existing.path, "warning");
    this.broadcastUi({ type: "workspace_updated", payload: await this.listWorkspaces() });
    this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
    return true;
  }

  async verifyWorkspace(id: string): Promise<Workspace> {
    const existing = this.ctx.storage.sql
      .exec<WorkspaceRow>("SELECT * FROM workspaces WHERE id = ?", id)
      .toArray()[0];
    if (!existing) {
      throw new Error("Workspace not found");
    }

    const response = await this.dispatchToolToClient("verify_workspace", { path: existing.path });
    const data = (response.result ?? {}) as { exists?: boolean; gitBranch?: string | null };
    const now = Date.now();
    this.ctx.storage.sql.exec(
      "UPDATE workspaces SET last_verified_at = ?, exists_on_client = ?, git_branch = ? WHERE id = ?",
      now,
      data.exists ? 1 : 0,
      data.gitBranch ?? null,
      id
    );
    const updated = mapWorkspaceRow(
      this.ctx.storage.sql.exec<WorkspaceRow>("SELECT * FROM workspaces WHERE id = ?", id).one()
    );
    this.broadcastUi({ type: "workspace_updated", payload: await this.listWorkspaces() });
    return updated;
  }

  async listDiffs(limit = 100): Promise<DiffRecord[]> {
    const safeLimit = Math.max(1, Math.min(500, limit));
    const rows = this.ctx.storage.sql
      .exec<DiffRow>("SELECT * FROM diffs ORDER BY created_at DESC LIMIT ?", safeLimit)
      .toArray();
    return rows.map(mapDiffRow);
  }

  async listCommands(limit = 100): Promise<CommandRecord[]> {
    const safeLimit = Math.max(1, Math.min(500, limit));
    const rows = this.ctx.storage.sql
      .exec<CommandRow>("SELECT * FROM commands ORDER BY created_at DESC LIMIT ?", safeLimit)
      .toArray();
    return rows.map(mapCommandRow);
  }

  async getCommandById(id: string): Promise<CommandRecord | null> {
    const rows = this.ctx.storage.sql
      .exec<CommandRow>("SELECT * FROM commands WHERE id = ?", id)
      .toArray();
    return rows[0] ? mapCommandRow(rows[0]) : null;
  }

  async listActivities(limit = 100): Promise<ActivityRecord[]> {
    const safeLimit = Math.max(1, Math.min(300, limit));
    const rows = this.ctx.storage.sql
      .exec<ActivityRow>("SELECT * FROM activities ORDER BY created_at DESC LIMIT ?", safeLimit)
      .toArray();
    return rows.map(mapActivityRow);
  }

  private async dispatchToolToClient(
    tool: string,
    args: Record<string, unknown>
  ): Promise<ToolResponsePayload> {
    const ws = this.getActiveClientSocket();
    if (!ws) {
      throw new Error(
        "No local client daemon is connected. Start packages/client on your machine to connect via WebSocket."
      );
    }

    const requestId = crypto.randomUUID();
    const workspaces = await this.listWorkspaces();
    const commandTimeoutMs = Number(this.getSetting("commandTimeoutMs") ?? "60000") || 60000;

    const payload: ToolRequestPayload = {
      type: "tool_request",
      requestId,
      tool,
      args,
      workspaces,
      commandTimeoutMs
    };

    const timeoutMs = Math.max(30_000, commandTimeoutMs + 15_000);

    return new Promise<ToolResponsePayload>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCalls.delete(requestId);
        reject(new Error(`Tool '${tool}' timed out after ${timeoutMs}ms waiting for local client`));
      }, timeoutMs);

      this.pendingCalls.set(requestId, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pendingCalls.delete(requestId);
        reject(err instanceof Error ? err : new Error("Failed to send message to client WebSocket"));
      }
    });
  }

  async executeRemoteTool(tool: string, args: Record<string, unknown>): Promise<unknown> {
    const res = await this.dispatchToolToClient(tool, args);
    if (!res.ok) {
      this.addActivity("tool_call", `Tool failed: ${tool}`, res.error ?? "Unknown error", "error");
      throw new Error(res.error ?? `Tool '${tool}' failed on local client`);
    }

    if (res.diff) {
      const diffRecord: DiffRecord = {
        id: crypto.randomUUID(),
        workspaceId: res.diff.workspaceId,
        workspaceName: res.diff.workspaceName,
        filePath: res.diff.filePath,
        operation: res.diff.operation,
        diffText: res.diff.diffText,
        additions: res.diff.additions,
        deletions: res.diff.deletions,
        summary: res.diff.summary,
        createdAt: Date.now()
      };
      this.ctx.storage.sql.exec(
        `INSERT INTO diffs (id, workspace_id, workspace_name, file_path, operation, diff_text, additions, deletions, summary, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        diffRecord.id,
        diffRecord.workspaceId,
        diffRecord.workspaceName,
        diffRecord.filePath,
        diffRecord.operation,
        diffRecord.diffText,
        diffRecord.additions,
        diffRecord.deletions,
        diffRecord.summary,
        diffRecord.createdAt
      );
      this.broadcastUi({ type: "diff_created", payload: diffRecord });
      this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
      this.addActivity(
        "diff",
        `${diffRecord.operation.toUpperCase()} ${diffRecord.filePath}`,
        `+${diffRecord.additions} / -${diffRecord.deletions} lines`,
        "success"
      );
    } else if (tool !== "list_workspaces" && tool !== "get_system_info") {
      this.addActivity("tool_call", `Executed ${tool}`, JSON.stringify(args).slice(0, 160), "info");
    }

    return res.result;
  }

  async createPendingCommand(input: {
    workspaceId: string | null;
    workspaceName: string | null;
    command: string;
    cwd: string;
    mode: ExecutionMode;
    modelRisk: RiskLevel;
    effectiveRisk: RiskLevel;
    riskReason: string;
  }): Promise<CommandRecord> {
    const record: CommandRecord = {
      id: crypto.randomUUID(),
      workspaceId: input.workspaceId,
      workspaceName: input.workspaceName,
      command: input.command,
      cwd: input.cwd,
      mode: input.mode,
      modelRisk: input.modelRisk,
      effectiveRisk: input.effectiveRisk,
      riskReason: input.riskReason,
      status: "pending_approval",
      exitCode: null,
      stdout: "",
      stderr: "",
      durationMs: null,
      createdAt: Date.now(),
      resolvedAt: null
    };

    this.ctx.storage.sql.exec(
      `INSERT INTO commands (
        id, workspace_id, workspace_name, command, cwd, mode,
        model_risk, effective_risk, risk_reason, status,
        exit_code, stdout, stderr, duration_ms, created_at, resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '', '', NULL, ?, NULL)`,
      record.id,
      record.workspaceId,
      record.workspaceName,
      record.command,
      record.cwd,
      record.mode,
      record.modelRisk,
      record.effectiveRisk,
      record.riskReason,
      record.status,
      record.createdAt
    );

    this.broadcastUi({ type: "command_updated", payload: record });
    this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
    this.addActivity(
      "approval",
      `Approval required (${record.effectiveRisk})`,
      `${record.command} — ${record.riskReason}`,
      "warning"
    );
    return record;
  }

  async runAndRecordCommand(input: {
    existingId?: string;
    workspaceId: string | null;
    workspaceName: string | null;
    command: string;
    cwd: string;
    mode: ExecutionMode;
    modelRisk: RiskLevel;
    effectiveRisk: RiskLevel;
    riskReason: string;
    approvalStatus: "auto_approved" | "user_approved" | "bypassed";
  }): Promise<CommandRecord> {
    const id = input.existingId ?? crypto.randomUUID();
    const now = Date.now();

    if (!input.existingId) {
      this.ctx.storage.sql.exec(
        `INSERT INTO commands (
          id, workspace_id, workspace_name, command, cwd, mode,
          model_risk, effective_risk, risk_reason, status,
          exit_code, stdout, stderr, duration_ms, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '', '', NULL, ?, NULL)`,
        id,
        input.workspaceId,
        input.workspaceName,
        input.command,
        input.cwd,
        input.mode,
        input.modelRisk,
        input.effectiveRisk,
        input.riskReason,
        input.approvalStatus,
        now
      );
    } else {
      this.ctx.storage.sql.exec(
        "UPDATE commands SET status = ?, resolved_at = ? WHERE id = ?",
        input.approvalStatus,
        now,
        id
      );
    }

    let exitCode: number | null = null;
    let stdout = "";
    let stderr = "";
    let durationMs = 0;
    let finalStatus: CommandStatus = input.approvalStatus;

    try {
      const res = await this.dispatchToolToClient("run_command", {
        command: input.command,
        cwd: input.cwd
      });
      if (!res.ok) {
        finalStatus = "failed";
        stderr = truncateOutput(res.error ?? "Command dispatch failed");
        exitCode = 1;
      } else if (res.commandResult) {
        exitCode = res.commandResult.exitCode;
        stdout = truncateOutput(res.commandResult.stdout);
        stderr = truncateOutput(res.commandResult.stderr);
        durationMs = res.commandResult.durationMs;
        finalStatus = exitCode === 0 ? input.approvalStatus : "failed";
      }
    } catch (err) {
      finalStatus = "failed";
      stderr = truncateOutput(err instanceof Error ? err.message : String(err));
      exitCode = 1;
    }

    const resolvedAt = Date.now();
    this.ctx.storage.sql.exec(
      `UPDATE commands
       SET status = ?, exit_code = ?, stdout = ?, stderr = ?, duration_ms = ?, resolved_at = ?
       WHERE id = ?`,
      finalStatus,
      exitCode,
      stdout,
      stderr,
      durationMs,
      resolvedAt,
      id
    );

    const record = mapCommandRow(
      this.ctx.storage.sql.exec<CommandRow>("SELECT * FROM commands WHERE id = ?", id).one()
    );
    this.broadcastUi({ type: "command_updated", payload: record });
    this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
    this.addActivity(
      "command",
      `Command ${finalStatus} (exit ${exitCode ?? "?"})`,
      `${record.command} @ ${record.cwd}`,
      exitCode === 0 ? "success" : "error"
    );
    return record;
  }

  async resolvePendingCommand(
    id: string,
    decision: "allow" | "reject",
    reason?: string
  ): Promise<CommandRecord | null> {
    const existing = await this.getCommandById(id);
    if (!existing) {
      return null;
    }
    if (existing.status !== "pending_approval") {
      return existing;
    }

    if (decision === "reject") {
      const now = Date.now();
      const stderrText = reason ? `Rejected by user: ${reason}` : "Rejected by user";
      this.ctx.storage.sql.exec(
        "UPDATE commands SET status = 'rejected', stderr = ?, resolved_at = ? WHERE id = ?",
        stderrText,
        now,
        id
      );
      const updated = mapCommandRow(
        this.ctx.storage.sql.exec<CommandRow>("SELECT * FROM commands WHERE id = ?", id).one()
      );
      this.broadcastUi({ type: "command_updated", payload: updated });
      this.broadcastUi({ type: "status_changed", payload: await this.getStatus() });
      this.addActivity("approval", "Command rejected", existing.command, "warning");
      return updated;
    }

    return this.runAndRecordCommand({
      existingId: existing.id,
      workspaceId: existing.workspaceId,
      workspaceName: existing.workspaceName,
      command: existing.command,
      cwd: existing.cwd,
      mode: existing.mode,
      modelRisk: existing.modelRisk,
      effectiveRisk: existing.effectiveRisk,
      riskReason: existing.riskReason,
      approvalStatus: "user_approved"
    });
  }
}
