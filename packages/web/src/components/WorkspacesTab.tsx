import { useState, type FormEvent } from "react";
import { CheckCircle2, FolderPlus, GitBranch, RefreshCw, Trash2, XCircle } from "lucide-react";
import type { Workspace } from "@gemini-mcp/shared";
import { api } from "../api.js";
import { useI18n } from "../i18n.js";

interface WorkspacesTabProps {
  deviceId: string;
  workspaces: Workspace[];
  clientOnline: boolean;
  onRefresh: () => Promise<void>;
}

export function WorkspacesTab({
  deviceId,
  workspaces,
  clientOnline,
  onRefresh
}: WorkspacesTabProps) {
  const { t } = useI18n();
  const [name, setName] = useState("");
  const [wsPath, setWsPath] = useState("");
  const [description, setDescription] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function handleAdd(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await api.addWorkspace(deviceId, { name, path: wsPath, description });
      setName("");
      setWsPath("");
      setDescription("");
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to add workspace");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleToggle(ws: Workspace) {
    await api.updateWorkspace(deviceId, ws.id, { enabled: !ws.enabled });
    await onRefresh();
  }

  async function handleVerify(id: string) {
    setVerifyingId(id);
    try {
      await api.verifyWorkspace(deviceId, id);
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to verify path");
    } finally {
      setVerifyingId(null);
    }
  }

  async function handleDelete(id: string) {
    await api.deleteWorkspace(deviceId, id);
    await onRefresh();
  }

  return (
    <div className="space-y-6">
      {/* Add Workspace Form */}
      <div className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-5">
        <div className="flex items-center gap-2 mb-1">
          <FolderPlus className="w-4 h-4 text-[var(--text-heading)]" />
          <h2 className="text-[14px] font-semibold text-[var(--text-heading)]">
            {t.addWorkspaceTitle}
          </h2>
        </div>
        <p className="text-[12px] text-[var(--text-muted)] mb-4">{t.addWorkspaceDesc}</p>

        <form onSubmit={handleAdd} className="grid grid-cols-1 md:grid-cols-12 gap-3">
          <div className="md:col-span-3">
            <label className="block text-[11px] font-medium text-[var(--text-muted)] mb-1">
              {t.wsNameLabel}
            </label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t.wsNamePlaceholder}
              className="w-full h-9 px-3 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] text-[13px] text-[var(--text-heading)] placeholder-[var(--text-faint)] focus:outline-none focus:border-[var(--border-focus)]"
            />
          </div>
          <div className="md:col-span-5">
            <label className="block text-[11px] font-medium text-[var(--text-muted)] mb-1">
              {t.wsPathLabel}
            </label>
            <input
              type="text"
              required
              value={wsPath}
              onChange={(e) => setWsPath(e.target.value)}
              placeholder={t.wsPathPlaceholder}
              className="w-full h-9 px-3 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] text-[13px] font-mono text-[var(--text-heading)] placeholder-[var(--text-faint)] focus:outline-none focus:border-[var(--border-focus)]"
            />
          </div>
          <div className="md:col-span-2">
            <label className="block text-[11px] font-medium text-[var(--text-muted)] mb-1">
              {t.wsNoteLabel}
            </label>
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t.wsNotePlaceholder}
              className="w-full h-9 px-3 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] text-[13px] text-[var(--text-heading)] placeholder-[var(--text-faint)] focus:outline-none focus:border-[var(--border-focus)]"
            />
          </div>
          <div className="md:col-span-2 flex items-end">
            <button
              type="submit"
              disabled={submitting || !wsPath.trim()}
              className="w-full h-9 rounded-md bg-[var(--btn-primary-bg)] text-[var(--btn-primary-fg)] text-[13px] font-medium hover:bg-[var(--btn-primary-hover)] disabled:opacity-40 cursor-pointer"
            >
              {submitting ? t.wsAdding : t.wsAddBtn}
            </button>
          </div>
        </form>

        {error && (
          <div className="mt-3 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-[12px] text-red-700 dark:text-red-400">
            {error}
          </div>
        )}
      </div>

      {/* Workspace List */}
      <div className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[var(--border-default)] flex flex-wrap items-center justify-between gap-2">
          <span className="text-[13px] font-medium text-[var(--text-heading)]">
            {t.registeredWorkspaces} ({workspaces.length})
          </span>
          <span className="text-[11px] text-[var(--text-muted)]">{t.wsBoundaryHint}</span>
        </div>

        {workspaces.length === 0 ? (
          <div className="py-16 text-center text-[13px] text-[var(--text-faint)] px-4">
            {t.wsEmpty}
          </div>
        ) : (
          <div className="divide-y divide-[var(--border-subtle)]">
            {workspaces.map((ws) => (
              <div
                key={ws.id}
                className="px-5 py-4 flex flex-wrap items-center justify-between gap-4 hover:bg-[var(--bg-subtle-hover)] transition-colors"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <span className="text-[14px] font-medium text-[var(--text-heading)]">
                      {ws.name}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[11px] font-medium border ${
                        ws.enabled
                          ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                          : "border-[var(--border-default)] bg-[var(--bg-canvas)] text-[var(--text-muted)]"
                      }`}
                    >
                      {ws.enabled ? t.wsEnabled : t.wsDisabled}
                    </span>
                    {ws.existsOnClient === true && (
                      <span className="inline-flex items-center gap-1 text-[11px] text-emerald-600 dark:text-emerald-400">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        {t.wsVerified}
                      </span>
                    )}
                    {ws.existsOnClient === false && (
                      <span className="inline-flex items-center gap-1 text-[11px] text-red-600 dark:text-red-400">
                        <XCircle className="w-3.5 h-3.5" />
                        {t.wsNotFound}
                      </span>
                    )}
                    {ws.gitBranch && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[var(--bg-canvas)] border border-[var(--border-default)] text-[11px] font-mono text-[var(--text-secondary)]">
                        <GitBranch className="w-3 h-3" />
                        {ws.gitBranch}
                      </span>
                    )}
                  </div>
                  <div className="mt-1 text-[12px] font-mono text-[var(--text-muted)] truncate">
                    {ws.path}
                  </div>
                  {ws.description && (
                    <div className="mt-0.5 text-[12px] text-[var(--text-faint)]">
                      {ws.description}
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-end gap-2 w-full sm:w-auto shrink-0">
                  <button
                    disabled={!clientOnline || verifyingId === ws.id}
                    onClick={() => handleVerify(ws.id)}
                    title={clientOnline ? t.wsVerifyBtn : t.offline}
                    className="h-9 sm:h-8 px-3 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:border-[var(--border-hover)] disabled:opacity-40 inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${verifyingId === ws.id ? "animate-spin" : ""}`}
                    />
                    {t.wsVerifyBtn}
                  </button>

                  <button
                    onClick={() => handleToggle(ws)}
                    className="h-9 sm:h-8 px-3 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-heading)] hover:border-[var(--border-hover)] cursor-pointer"
                  >
                    {ws.enabled ? t.wsDisableBtn : t.wsEnableBtn}
                  </button>

                  <button
                    onClick={() => handleDelete(ws.id)}
                    className="h-9 w-9 sm:h-8 sm:w-8 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] text-[var(--text-muted)] hover:text-red-500 hover:border-red-500/40 inline-flex items-center justify-center cursor-pointer"
                    title={t.wsRemoveTitle}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
