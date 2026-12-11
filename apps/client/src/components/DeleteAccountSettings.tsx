"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { UserX } from "lucide-react";
import * as api from "@/api/client";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { InlineError } from "@/components/ui/inline-error";

const ROW_STYLE = { background: "var(--orchestr-surface-card)", border: "1px solid var(--orchestr-line)" } as const;
const MUTED = { color: "var(--orchestr-ink-subtle)" } as const;

type Stage =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "failed"; message: string }
  | { kind: "reauth" }
  | { kind: "blocked"; preview: api.AccountDeletionPreview }
  | { kind: "confirming"; preview: api.AccountDeletionPreview }
  | { kind: "deleting" };

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

function workspaceLine(w: api.AccountDeletionPreview["own_workspaces"][number]): string {
  const what = `${plural(w.workflows, "workflow")}, ${plural(w.connections, "connection")}`;
  return w.personal ? `Your personal workspace — ${what}` : `${w.name} — ${what}`;
}

function leaveLine(l: api.AccountDeletionPreview["leaves"][number]): string {
  if (l.workflows === 0 || !l.passes_to) return l.name;
  return `${l.name} — your ${plural(l.workflows, "workflow")} pass to ${l.passes_to}`;
}

const RESUME = "delete";
const sameEmail = (typed: string, email: string): boolean => typed.trim().toLowerCase() === email.trim().toLowerCase();

function signInAgain(): void {
  api.forgetDeletedSession();
  window.location.assign(`/login?redirect_url=${encodeURIComponent(`/settings?${RESUME}=1`)}`);
}

function resumeAsked(): boolean {
  const url = new URL(window.location.href);
  if (url.searchParams.get(RESUME) !== "1") return false;
  url.searchParams.delete(RESUME);
  window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  return true;
}

/** Settings → Delete account: shows what deletion erases and what stops it, asks for a recent sign-in and the typed email, then signs out to the after page. */
export default function DeleteAccountSettings() {
  const [stage, setStage] = useState<Stage>({ kind: "idle" });
  const opener = useRef<HTMLButtonElement>(null);
  const section = useRef<HTMLElement>(null);

  const load = useCallback(async () => {
    try {
      const preview = await api.previewAccountDeletion();
      if (preview.blockers.length > 0) setStage({ kind: "blocked", preview });
      else if (preview.reauth_required) setStage({ kind: "reauth" });
      else setStage({ kind: "confirming", preview });
    } catch (e) {
      setStage({ kind: "failed", message: e instanceof Error ? e.message : "Couldn't check your account" });
    }
  }, []);

  const check = useCallback(async () => {
    setStage({ kind: "checking" });
    await load();
  }, [load]);

  useEffect(() => {
    if (!resumeAsked()) return;
    section.current?.scrollIntoView?.({ block: "start" });
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a resume after signing in shows the check it starts
    void check();
  }, [check]);

  const confirm = async (typed: string) => {
    setStage({ kind: "deleting" });
    try {
      await api.deleteAccount(typed.trim());
      api.forgetDeletedSession();
      window.location.assign("/account-deleted");
    } catch (e) {
      if (e instanceof api.ApiError && e.code === "reauth_required") {
        setStage({ kind: "reauth" });
      } else if (e instanceof api.ApiError && e.code === "account_deletion_blocked") {
        await check();
      } else {
        setStage({ kind: "failed", message: e instanceof Error ? e.message : "Couldn't delete your account" });
      }
    }
  };

  const busy = stage.kind === "checking" || stage.kind === "deleting";

  return (
    <section ref={section} className="mb-10" aria-labelledby="delete-account-heading">
      <h2
        id="delete-account-heading"
        className="text-xs text-[var(--orchestr-ink-muted)] font-semibold uppercase tracking-wider mb-4"
      >
        Delete account
      </h2>
      <div className="rounded-lg p-5" style={ROW_STYLE}>
        <div className="flex items-center gap-4">
          <div
            className="w-10 h-10 rounded-lg flex items-center justify-center shrink-0"
            style={{ background: "var(--orchestr-danger-tint)", color: "var(--orchestr-danger)" }}
          >
            <UserX size={16} />
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium m-0" style={{ color: "var(--orchestr-ink)" }}>
              Delete my account
            </p>
            <p className="text-xs mt-0.5 m-0" style={MUTED}>
              Erases your workflows, runs, connections and keys. What you made in shared workspaces stays, shown as
              Deleted user.
            </p>
          </div>
          <Button ref={opener} variant="destructive" size="sm" disabled={busy} onClick={() => void check()}>
            {stage.kind === "checking" ? "Checking..." : stage.kind === "deleting" ? "Deleting..." : "Delete account"}
          </Button>
        </div>

        {stage.kind === "failed" && (
          <div className="mt-3">
            <InlineError message={stage.message} onRetry={() => void check()} />
          </div>
        )}

        {stage.kind === "reauth" && (
          <div className="mt-4 flex items-center justify-between gap-3" role="status">
            <p className="text-xs m-0" style={MUTED}>
              Sign in again to delete your account — your last sign-in was more than 10 minutes ago.
            </p>
            <Button variant="secondary" size="sm" onClick={signInAgain}>
              Sign in again
            </Button>
          </div>
        )}

        {stage.kind === "blocked" && (
          <div className="mt-4" role="alert">
            <p className="text-xs m-0 font-medium" style={{ color: "var(--orchestr-danger)" }}>
              Your account can&apos;t be deleted yet:
            </p>
            <ul className="text-xs mt-2 mb-0 pl-4 flex flex-col gap-1" style={{ color: "var(--orchestr-ink-muted)" }}>
              {stage.preview.blockers.map((b) => (
                <li key={`${b.code}:${b.org_id ?? ""}`}>{b.message}</li>
              ))}
            </ul>
            <div className="flex justify-end mt-3">
              <Button variant="ghost" size="sm" onClick={() => setStage({ kind: "idle" })}>
                Dismiss
              </Button>
            </div>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={stage.kind === "confirming"}
        title="Delete your account?"
        message="This erases these workspaces and everything in them, signs you out everywhere, and frees your email for a new account."
        consequence="This cannot be undone."
        nameEcho={stage.kind === "confirming" ? stage.preview.email : undefined}
        echoMatches={(typed) => stage.kind === "confirming" && sameEmail(typed, stage.preview.email)}
        confirmLabel="Delete my account"
        returnFocusTo={() => opener.current}
        onConfirm={(typed) => void confirm(typed)}
        onCancel={() => setStage({ kind: "idle" })}
      >
        {stage.kind === "confirming" && (
          <div className="mt-3 flex flex-col gap-3">
            <ul className="text-xs m-0 pl-4 flex flex-col gap-1" style={{ color: "var(--orchestr-ink-muted)" }}>
              {stage.preview.own_workspaces.map((w) => (
                <li key={w.org_id}>{workspaceLine(w)}</li>
              ))}
            </ul>
            {stage.preview.leaves.length > 0 && (
              <div>
                <p className="text-xs m-0" style={MUTED}>
                  You&apos;ll leave these workspaces; they keep what you made there:
                </p>
                <ul className="text-xs mt-1 mb-0 pl-4 flex flex-col gap-1" style={{ color: "var(--orchestr-ink-muted)" }}>
                  {stage.preview.leaves.map((l) => (
                    <li key={l.org_id}>{leaveLine(l)}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </ConfirmDialog>
    </section>
  );
}
