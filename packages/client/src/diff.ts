import { createTwoFilesPatch } from "diff";
import type { DiffRecord, Workspace } from "@gemini-mcp/shared";

export function buildDiffPayload(params: {
  filePath: string;
  oldContent: string;
  newContent: string;
  operation: DiffRecord["operation"];
  workspace: Workspace | null;
  summary: string;
}): Omit<DiffRecord, "id" | "createdAt"> {
  const patch = createTwoFilesPatch(
    `a/${params.filePath}`,
    `b/${params.filePath}`,
    params.oldContent,
    params.newContent,
    "",
    "",
    { context: 3 }
  );

  let additions = 0;
  let deletions = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) {
      additions += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      deletions += 1;
    }
  }

  return {
    workspaceId: params.workspace?.id ?? null,
    workspaceName: params.workspace?.name ?? null,
    filePath: params.filePath,
    operation: params.operation,
    diffText: patch,
    additions,
    deletions,
    summary: params.summary
  };
}
