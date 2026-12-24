"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { useRouter } from "next/navigation";
import * as api from "@/api/client";
import { actsAsOwner, useOrgs } from "@/store/useOrgs";
import { useWorkflow } from "@/store/useWorkflow";
import { useWorkflowContext } from "./WorkflowDetail";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { RetryRegion } from "@/components/ui/retry-region";
import { toast } from "@/lib/toast";
import { useDocumentTitle } from "@/lib/useDocumentTitle";

export default function WorkflowSettingsPage() {
  useDocumentTitle("Workflow settings");
  const { workflowId, workflowName, setWorkflowName } = useWorkflowContext();
  const forgetWorkflow = useWorkflow((s) => s.forgetWorkflow);
  const router = useRouter();
  // Unknown while the list of workspaces loads: the service refuses who may not.
  const mayDelete = useOrgs(actsAsOwner) !== false;

  const field = useId();
  const [name, setName] = useState(workflowName);
  const [description, setDescription] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const load = useCallback(
    () =>
      api.getWorkflow(workflowId).then(
        (wf) => {
          setName(wf.name);
          setDescription(wf.description ?? "");
          setLoaded(true);
          setLoadError(null);
        },
        (e) => setLoadError(e instanceof Error ? e.message : "Couldn't load the settings"),
      ),
    [workflowId],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      const updated = await api.updateWorkflow(workflowId, {
        name: name.trim(),
        description: description.trim(),
      });
      setName(updated.name);
      setWorkflowName(updated.name);
      toast.success("Settings saved");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to save");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    setConfirmingDelete(false);
    setDeleting(true);
    try {
      await api.deleteWorkflow(workflowId);
      forgetWorkflow(workflowId);
      toast.success(`Workflow "${name || workflowName}" deleted`);
      router.push("/");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to delete");
      setDeleting(false);
    }
  };

  return (
    <div>
      <h2 className="text-[18px] font-semibold text-[var(--orchestr-ink)] m-0 mb-6">Workflow settings</h2>

      {error && (
        <div
          role="alert"
          className="py-2 px-4 rounded-lg text-[11px] mb-4"
          style={{ background: "var(--orchestr-danger-tint)", color: "var(--orchestr-danger)" }}
        >
          {error}
        </div>
      )}

      {/* Metadata */}
      <section
        className="rounded-lg p-5 mb-6"
        style={{ background: "var(--orchestr-surface-card)", border: "1px solid var(--orchestr-line)" }}
      >
        <h3 className="text-[13px] font-semibold m-0 mb-4" style={{ color: "var(--orchestr-ink-muted)" }}>
          General
        </h3>
        <RetryRegion error={loadError} onRetry={load} className="space-y-4">
          <div>
            <label htmlFor={`${field}-name`} className="block text-[11px] mb-1.5" style={{ color: "var(--orchestr-ink-muted)" }}>
              Name
            </label>
            <input
              id={`${field}-name`}
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full py-2 px-3 rounded-lg text-[13px] outline-none"
              style={{
                color: "var(--orchestr-ink)",
                background: "var(--orchestr-surface-raised)",
                border: "1px solid var(--orchestr-line)",
              }}
            />
          </div>
          <div>
            <label htmlFor={`${field}-description`} className="block text-[11px] mb-1.5" style={{ color: "var(--orchestr-ink-muted)" }}>
              Description
            </label>
            <textarea
              id={`${field}-description`}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={3}
              placeholder="Optional description..."
              className="w-full py-2 px-3 rounded-lg text-[13px] outline-none resize-none"
              style={{
                color: "var(--orchestr-ink)",
                background: "var(--orchestr-surface-raised)",
                border: "1px solid var(--orchestr-line)",
              }}
            />
          </div>
          <div className="flex items-center gap-3">
            <Button onClick={handleSave} disabled={saving || !loaded || !name.trim()}>
              {saving ? "Saving..." : "Save changes"}
            </Button>
            {loaded && !name.trim() && (
              <p className="text-[12px] m-0" style={{ color: "var(--orchestr-ink-muted)" }}>
                A workflow needs a name.
              </p>
            )}
          </div>
        </RetryRegion>
      </section>

      {/* Danger zone */}
      <section
        className="rounded-lg p-5"
        style={{ background: "var(--orchestr-danger-tint)", border: "1px solid var(--orchestr-danger-tint)" }}
      >
        <h3 className="text-[13px] font-semibold text-[var(--orchestr-danger)] m-0 mb-3">Danger zone</h3>
        <p className="text-[11px] mb-3" style={{ color: "var(--orchestr-ink-subtle)" }}>
          {mayDelete ? "Permanently delete this workflow and all its versions, branches, and reviews." : "Only an owner or admin of this organization can delete the workflow."}
        </p>
        <Button
          variant="destructive"
          disabled={deleting || !mayDelete}
          aria-busy={deleting}
          onClick={() => setConfirmingDelete(true)}
        >
          {deleting ? "Deleting — removing its triggers from their apps…" : "Delete workflow"}
        </Button>
      </section>

      <ConfirmDialog
        open={confirmingDelete}
        title="Delete workflow?"
        message={`"${name || workflowName}" is deleted with all its versions, branches and reviews. It stops running, and its triggers are removed from their apps.`}
        consequence="This cannot be undone."
        nameEcho={name || workflowName}
        confirmLabel="Delete workflow"
        onConfirm={handleDelete}
        onCancel={() => setConfirmingDelete(false)}
      />
    </div>
  );
}
