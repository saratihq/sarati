"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { UserX } from "lucide-react";
import * as api from "@/api/client";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { InlineError } from "@/components/ui/inline-error";
import { SettingsRowHeader } from "@/components/ui/settings-row";
import { SettingsCard, SettingsSection } from "@/components/ui/settings-section";
import { keepInView } from "@/lib/keepInView";
import { SETTINGS_PAGE } from "@/lib/settingsRoutes";
import { useRetryHandBack } from "@/lib/useRetryHandBack";
import { ReverifyDialog } from "./ReverifyDialog";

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

function resumeAsked(): boolean {
  const url = new URL(window.location.href);
  if (url.searchParams.get(RESUME) !== "1") return false;
  url.searchParams.delete(RESUME);
  window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  return true;
}

/** Security → Danger zone: shows what deletion erases and what stops it, confirms it's you in place and asks for the typed email, then signs out to the after page. */
export default function DeleteAccountSettings() {
  const [stage, setStage] = useState<Stage>({ kind: "idle" });
  const opener = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const { retrying, run } = useRetryHandBack(stage.kind !== "failed", () => card.current);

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
    // Never stopped here: React's development re-run would end it, and it ends at the person's first scroll, key or click.
    keepInView("delete-account");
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
        // Its confirm closed as the deletion was sent, handing focus to Delete account.
        await run(check, opener.current);
      } else {
        setStage({ kind: "failed", message: e instanceof Error ? e.message : "Couldn't delete your account" });
      }
    }
  };

  const checking = stage.kind === "checking" || retrying;
  const busy = checking || stage.kind === "deleting";

  return (
    <SettingsSection id="delete-account" title="Danger zone" danger>
      <SettingsCard danger ref={card}>
        <SettingsRowHeader
          danger
          icon={<UserX size={16} />}
          label="Delete my account"
          detail="Erases your personal workspace, any organization you're the only member of, and every connection and key you hold. In organizations you share, what you made stays, shown as Deleted user."
        >
          <Button
            ref={opener}
            variant="destructive"
            size="sm"
            aria-disabled={busy || undefined}
            className="aria-disabled:opacity-50 aria-disabled:cursor-wait"
            onClick={() => !busy && void run(check)}
          >
            {checking ? "Checking..." : stage.kind === "deleting" ? "Deleting..." : "Delete account"}
          </Button>
        </SettingsRowHeader>

        {stage.kind === "failed" && (
          <div className="mt-3">
            <InlineError message={stage.message} retrying={retrying} onRetry={() => void run(load)} />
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
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setStage({ kind: "idle" });
                  opener.current?.focus();
                }}
              >
                Dismiss
              </Button>
            </div>
          </div>
        )}
      </SettingsCard>

      <ReverifyDialog
        open={stage.kind === "reauth"}
        why="Deleting your account needs you to confirm it's you."
        returnTo={`${SETTINGS_PAGE.security}?${RESUME}=1`}
        onConfirmed={() => void check()}
        onCancel={() => setStage({ kind: "idle" })}
        returnFocusTo={() => opener.current}
      />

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
    </SettingsSection>
  );
}
