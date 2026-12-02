export type ExecutionMode = "auto" | "bypass";

export type RiskLevel = "safe" | "moderate" | "high";

export type CommandStatus =
  | "pending_approval"
  | "auto_approved"
  | "user_approved"
  | "bypassed"
  | "rejected"
  | "completed"
  | "failed";

export interface Workspace {
  id: string;
  name: string;
  path: string;
  description: string;
  enabled: boolean;
  createdAt: number;
  lastVerifiedAt: number | null;
  existsOnClient: boolean | null;
  gitBranch: string | null;
}

export interface DiffRecord {
  id: string;
  workspaceId: string | null;
  workspaceName: string | null;
  filePath: string;
  operation: "write" | "edit" | "delete" | "create";
  diffText: string;
  additions: number;
  deletions: number;
  summary: string;
  createdAt: number;
}

export interface CommandRecord {
  id: string;
  workspaceId: string | null;
  workspaceName: string | null;
  command: string;
  cwd: string;
  mode: ExecutionMode;
  modelRisk: RiskLevel;
  effectiveRisk: RiskLevel;
  riskReason: string;
  status: CommandStatus;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number | null;
  createdAt: number;
  resolvedAt: number | null;
}

export interface ActivityRecord {
  id: string;
  type: "tool_call" | "diff" | "command" | "approval" | "client" | "settings" | "workspace";
  title: string;
  detail: string;
  status: "info" | "success" | "warning" | "error";
  createdAt: number;
}

export interface DeviceSummary {
  deviceId: string;
  name: string;
  hostname: string;
  platform: string;
  arch: string;
  nodeVersion: string;
  online: boolean;
  connectedAt: number | null;
  lastSeenAt: number | null;
  createdAt: number;
}

export interface GlobalSettings {
  clientTokenPreview: string;
  clientTokenFull?: string;
  passwordUpdatedAt: number | null;
  deviceCount: number;
}

export interface PublicSettings {
  deviceId: string;
  executionMode: ExecutionMode;
  gatewayHeaderName: string;
  gatewayTokenPreview: string;
  gatewayTokenFull?: string;
  commandTimeoutMs: number;
}

export interface ClientInfo {
  clientId: string;
  deviceId: string;
  name: string;
  hostname: string;
  platform: string;
  arch: string;
  nodeVersion: string;
  pid: number;
  connectedAt: number;
  lastSeenAt: number;
}

export interface SystemStatus {
  deviceId: string;
  mcpPath: string;
  online: boolean;
  client: ClientInfo | null;
  executionMode: ExecutionMode;
  workspaceCount: number;
  enabledWorkspaceCount: number;
  pendingApprovalCount: number;
  diffCount: number;
  commandCount: number;
}

export interface ClientHelloPayload {
  type: "client_hello";
  deviceId: string;
  name: string;
  hostname: string;
  platform: string;
  arch: string;
  nodeVersion: string;
  pid: number;
}

export interface DeviceAssignedPayload {
  type: "device_assigned";
  deviceId: string;
  deviceName: string;
  mcpUrl: string;
  gatewayToken: string;
  gatewayHeaderName: string;
}

export interface ToolRequestPayload {
  type: "tool_request";
  requestId: string;
  tool: string;
  args: Record<string, unknown>;
  workspaces: Workspace[];
  commandTimeoutMs: number;
}

export interface ToolResponsePayload {
  type: "tool_response";
  requestId: string;
  ok: boolean;
  result?: unknown;
  error?: string;
  diff?: Omit<DiffRecord, "id" | "createdAt">;
  commandResult?: {
    exitCode: number;
    stdout: string;
    stderr: string;
    durationMs: number;
    cwd: string;
  };
}

export type WsClientMessage = ClientHelloPayload | ToolResponsePayload;
export type WsServerToClientMessage = ToolRequestPayload | DeviceAssignedPayload;

export interface UiEvent {
  type:
    | "snapshot"
    | "status_changed"
    | "diff_created"
    | "command_updated"
    | "workspace_updated"
    | "settings_updated"
    | "activity_created";
  payload: unknown;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "list_workspaces",
    description:
      "List all registered local workspace directories on the connected client machine, including their names, paths, enabled state, and git branch.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: "list_dir",
    description: "List files and subdirectories inside a workspace directory.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Absolute path inside an enabled workspace, or relative path if workspace is provided."
        },
        workspace: {
          type: "string",
          description: "Optional workspace name or id to resolve relative paths against."
        },
        include_hidden: {
          type: "boolean",
          description: "Include dotfiles/hidden entries (default false)."
        }
      },
      required: ["path"]
    }
  },
  {
    name: "find_files",
    description: "Recursively search for files matching a glob or substring pattern inside a workspace.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Root directory path to search within an enabled workspace."
        },
        workspace: {
          type: "string",
          description: "Optional workspace name or id."
        },
        pattern: {
          type: "string",
          description: "Filename pattern or glob (e.g. '*.ts', 'package.json')."
        },
        max_results: {
          type: "integer",
          description: "Maximum files to return (default 100, max 500)."
        }
      },
      required: ["path"]
    }
  },
  {
    name: "read_file",
    description:
      "Read a file from an enabled workspace. Supports plain text/code files (with optional 1-based start_line/end_line) as well as images (PNG, JPEG, GIF, WebP, BMP), PDFs, and audio files (MP3, WAV, OGG, M4A, FLAC, AAC) up to 700 KB returned as native MCP multimodal content.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "File path inside an enabled workspace."
        },
        workspace: {
          type: "string",
          description: "Optional workspace name or id."
        },
        start_line: {
          type: "integer",
          description: "1-based inclusive start line."
        },
        end_line: {
          type: "integer",
          description: "1-based inclusive end line."
        }
      },
      required: ["path"]
    }
  },
  {
    name: "write_file",
    description:
      "Create or overwrite a file inside an enabled workspace. Automatically records a unified diff in the WebUI.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Target file path inside an enabled workspace."
        },
        workspace: {
          type: "string",
          description: "Optional workspace name or id."
        },
        content: {
          type: "string",
          description: "Full file contents to write."
        }
      },
      required: ["path", "content"]
    }
  },
  {
    name: "edit_file",
    description:
      "Apply an exact search-and-replace edit to an existing file inside an enabled workspace. Records a unified diff in the WebUI.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "File path inside an enabled workspace."
        },
        workspace: {
          type: "string",
          description: "Optional workspace name or id."
        },
        target: {
          type: "string",
          description: "Exact existing text block to replace."
        },
        replacement: {
          type: "string",
          description: "Replacement text."
        },
        replace_all: {
          type: "boolean",
          description: "Replace all occurrences instead of requiring a unique match (default false)."
        }
      },
      required: ["path", "target", "replacement"]
    }
  },
  {
    name: "delete_file",
    description: "Delete a file inside an enabled workspace and record the deletion diff in the WebUI.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "File path inside an enabled workspace."
        },
        workspace: {
          type: "string",
          description: "Optional workspace name or id."
        }
      },
      required: ["path"]
    }
  },
  {
    name: "grep_search",
    description: "Search file contents for a text or regex pattern inside an enabled workspace.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Directory or file path inside an enabled workspace."
        },
        workspace: {
          type: "string",
          description: "Optional workspace name or id."
        },
        query: {
          type: "string",
          description: "Search string or regular expression."
        },
        is_regex: {
          type: "boolean",
          description: "Treat query as regex (default false)."
        },
        case_sensitive: {
          type: "boolean",
          description: "Case-sensitive search (default true)."
        },
        max_results: {
          type: "integer",
          description: "Maximum matches to return (default 100, max 300)."
        }
      },
      required: ["path", "query"]
    }
  },
  {
    name: "run_command",
    description:
      "Execute a shell command inside an enabled workspace. In 'auto' mode, you MUST evaluate risk_level ('safe' | 'moderate' | 'high') and risk_reason. If risk is 'moderate' or 'high' (or upgraded by safety policy), the server returns APPROVAL_REQUIRED with an approval_id: ask the user in chat to reply '允许' or '拒绝'. If approved, call run_command again with the exact same command, cwd, user_approved=true, and approval_id. If rejected, call reject_command(approval_id).",
    inputSchema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "Shell command to run."
        },
        cwd: {
          type: "string",
          description: "Working directory inside an enabled workspace (defaults to workspace root if omitted when workspace is specified)."
        },
        workspace: {
          type: "string",
          description: "Optional workspace name or id."
        },
        risk_level: {
          type: "string",
          enum: ["safe", "moderate", "high"],
          description:
            "Model-assessed risk level: 'safe' (read-only/status/tests/lint), 'moderate' (installs/builds/file mutations/git commit), 'high' (deletions/system changes/network scripts/force git)."
        },
        risk_reason: {
          type: "string",
          description: "Brief explanation of why this command has the specified risk level."
        },
        user_approved: {
          type: "boolean",
          description: "Set to true ONLY after the user explicitly replied '允许' in the conversation."
        },
        approval_id: {
          type: "string",
          description: "Approval ID returned by the prior APPROVAL_REQUIRED response."
        }
      },
      required: ["command", "risk_level", "risk_reason"]
    }
  },
  {
    name: "reject_command",
    description:
      "Mark a pending command approval as rejected after the user replies '拒绝' in the conversation.",
    inputSchema: {
      type: "object",
      properties: {
        approval_id: {
          type: "string",
          description: "The approval_id returned when run_command requested user confirmation."
        },
        reason: {
          type: "string",
          description: "Optional user rejection reason."
        }
      },
      required: ["approval_id"]
    }
  },
  {
    name: "git_status",
    description: "Run git status (--short --branch) in an enabled workspace.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Directory inside an enabled workspace."
        },
        workspace: {
          type: "string",
          description: "Optional workspace name or id."
        }
      }
    }
  },
  {
    name: "git_diff",
    description: "Get git diff for an enabled workspace or specific file.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Directory or file inside an enabled workspace."
        },
        workspace: {
          type: "string",
          description: "Optional workspace name or id."
        },
        staged: {
          type: "boolean",
          description: "Show staged changes (--staged)."
        }
      }
    }
  },
  {
    name: "get_system_info",
    description: "Return OS, architecture, Node version, hostname, and active workspaces of the connected client machine.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    }
  }
];
