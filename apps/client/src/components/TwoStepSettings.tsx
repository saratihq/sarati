"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, ShieldCheck } from "lucide-react";
import * as api from "@/api/client";
import { codeOf } from "@/components/EmailedCode";
import { AuthAlert } from "@/components/LocalAuthForm";
import { ReverifyDialog } from "@/components/ReverifyDialog";
import { SecondFactorField } from "@/components/SecondFactorField";
import { BackupCodesDialog, TwoStepSetupDialog } from "@/components/TwoStepSetupDialog";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { SettingsFailedRow, SettingsRowHeader } from "@/components/ui/settings-row";
import { ROW_PADDING, SettingsList, SettingsSection, SettingsSkeletonRow } from "@/components/ui/settings-section";
import { authErrorOf, codeRefusalOf, type AuthErrorCopy } from "@/lib/authErrors";
import { keepInView } from "@/lib/keepInView";
import { resumeHref, takeResumeFlag } from "@/lib/resumeFlag";
import { factorOf, factorReady, type FactorDraft } from "@/lib/secondFactor";
import { SETTINGS_PAGE } from "@/lib/settingsRoutes";
import { toast } from "@/lib/toast";
import { useRetryHandBack } from "@/lib/useRetryHandBack";

// A confirm-it's-you round trip comes back to Settings → Security with it, to set up two-step again.
const TWO_STEP_FLAG = "two_step";

const SECTION_ID = "two-step";
const LOW_CODES = 2;
const OFF: api.TwoStepState = { on: false, backup_codes_left: 0 };

type Load = { kind: "loading" } | { kind: "failed" } | { kind: "ready"; twoStep: api.TwoStepState; followsProvider: boolean };

/** What a code is asked for: new backup codes, or turning two-step off. */
type Asked = "codes" | "off";

function codesLeft(n: number): string {
  if (n === 0) return "On — no backup codes left. Make new ones so you can still sign in without your app.";
  const left = `${n} backup code${n === 1 ? "" : "s"} left`;
  return n <= LOW_CODES ? `On — only ${left}. Make new ones before you run out.` : `On — ${left}`;
}

/** Settings → Security → Two-step verification: an authenticator app asked for after every sign-in, its backup codes, and turning it off; read again at each new `version`. */
export default function TwoStepSettings({ version = 0, onChanged }: { version?: number; onChanged?: () => void }) {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [setUp, setSetUp] = useState<api.TwoStepSetUp | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<AuthErrorCopy | null>(null);
  const [reverifying, setReverifying] = useState(false);
  const [asked, setAsked] = useState<Asked | null>(null);
  const [newCodes, setNewCodes] = useState<string[] | null>(null);
  const turnedOn = useRef(false);
  const row = useRef<HTMLDivElement>(null);
  const rowButton = useCallback(() => row.current?.querySelector<HTMLButtonElement>("button"), []);
  const setUpButton = useRef<HTMLButtonElement>(null);
  const toSetUp = useCallback(() => setUpButton.current, []);
  const retry = useRetryHandBack(load.kind !== "failed", () => row.current);

  const read = useCallback(async () => {
    try {
      const me = await api.authMe();
      setLoad({ kind: "ready", twoStep: me.sign_in.two_step, followsProvider: api.followsProvider(me.sign_in) });
    } catch {
      setLoad({ kind: "failed" });
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the mount fetch, again at each new `version`
    void read();
  }, [read, version]);

  const start = useCallback(async () => {
    setStarting(true);
    setStartError(null);
    try {
      const begun = await api.startTwoStep();
      turnedOn.current = false;
      setSetUp(begun);
    } catch (err) {
      const refused = codeOf(err);
      if (refused === "reauth_required") setReverifying(true);
      else if (refused === "two_step_already_on") void read();
      else setStartError(authErrorOf(err));
    } finally {
      setStarting(false);
    }
  }, [read]);

  useEffect(() => {
    if (!takeResumeFlag(TWO_STEP_FLAG)) return;
    keepInView(SECTION_ID);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a confirm-it's-you round trip comes back to the set-up it began
    void start();
  }, [start]);

  const changed = () => {
    onChanged?.();
    void read();
  };

  const closeSetUp = () => {
    setSetUp(null);
    if (turnedOn.current) {
      toast.success("Two-step verification is on", "Every other device was signed out. Signing in now asks for a code from your app.");
      return;
    }
    // A set-up left unconfirmed is discarded now rather than at its 30 minutes; failing that, it lapses then.
    void api.turnOffTwoStep(null).catch(() => undefined);
  };

  const body = () => {
    if (load.kind === "loading") return <SettingsSkeletonRow label="Loading two-step verification" />;
    if (load.kind === "failed") {
      return (
        <SettingsFailedRow
          icon={<ShieldCheck size={16} />}
          label="Authenticator app"
          detail="Couldn't load two-step verification"
          retrying={retry.retrying}
          onRetry={() => void retry.run(read)}
        />
      );
    }
    const { twoStep, followsProvider } = load;
    const low = twoStep.on && twoStep.backup_codes_left <= LOW_CODES;
    return (
      <div ref={row} className={ROW_PADDING}>
        <SettingsRowHeader
          icon={<ShieldCheck size={16} />}
          label="Authenticator app"
          detail={
            twoStep.on ? (
              <span style={low ? { color: "var(--orchestr-warning)" } : undefined}>{codesLeft(twoStep.backup_codes_left)}</span>
            ) : (
              "Off — turn it on to be asked for a code from an authenticator app each time you sign in"
            )
          }
        >
          {twoStep.on ? (
            <div className="flex gap-2">
              <Button variant="secondary" size="sm" onClick={() => setAsked("codes")}>
                New backup codes
              </Button>
              <Button variant="secondary" size="sm" onClick={() => setAsked("off")}>
                Turn off
              </Button>
            </div>
          ) : (
            <Button ref={setUpButton} variant="secondary" size="sm" pending={starting} onClick={() => void start()}>
              {starting && <Loader2 className="animate-spin" aria-hidden />}
              {starting ? "Starting..." : "Set up"}
            </Button>
          )}
        </SettingsRowHeader>
        {followsProvider && !twoStep.on && (
          <p className="text-[11px] mt-3 m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
            {
              "You sign in through your organization's identity provider, which usually asks for its own second step. Turning this on adds a code from your app after it."
            }
          </p>
        )}
        {startError && (
          <div className="mt-3">
            <AuthAlert error={startError} id="two-step-start-error" />
          </div>
        )}
      </div>
    );
  };

  return (
    <SettingsSection
      id={SECTION_ID}
      title="Two-step verification"
      description="A code from an authenticator app, asked for after your password, Google, GitHub or single sign-on."
    >
      <SettingsList>{body()}</SettingsList>

      {setUp && (
        <TwoStepSetupDialog
          key={setUp.secret}
          setUp={setUp}
          onRestart={() => void start()}
          onTurnedOn={() => {
            turnedOn.current = true;
            changed();
          }}
          onClose={closeSetUp}
          returnTo={resumeHref(SETTINGS_PAGE.security, TWO_STEP_FLAG)}
          returnFocusTo={rowButton}
        />
      )}
      <ReverifyDialog
        open={reverifying}
        why="Turning on two-step verification needs you to confirm it's you."
        returnTo={resumeHref(SETTINGS_PAGE.security, TWO_STEP_FLAG)}
        onConfirmed={() => {
          setReverifying(false);
          void start();
        }}
        onCancel={() => setReverifying(false)}
        returnFocusTo={rowButton}
      />
      {asked && (
        <TwoStepCodeDialog
          asked={asked}
          onDone={(codes) => {
            setAsked(null);
            if (codes) return setNewCodes(codes);
            setLoad((shown) => (shown.kind === "ready" ? { ...shown, twoStep: OFF } : shown));
            toast.success("Two-step verification is off", "Signing in no longer asks for a code from your app.");
            changed();
          }}
          onCancel={() => setAsked(null)}
          onOff={changed}
          returnFocusTo={toSetUp}
        />
      )}
      {newCodes && (
        <BackupCodesDialog
          title="Your new backup codes"
          codes={newCodes}
          onDone={() => {
            setNewCodes(null);
            toast.success("New backup codes made", "Your old backup codes no longer work.");
            changed();
          }}
          returnFocusTo={rowButton}
        />
      )}
    </SettingsSection>
  );
}

const ASKED_COPY: Record<Asked, { title: string; message: string; label: string; busy: string }> = {
  codes: {
    title: "Make new backup codes?",
    message: "Your current backup codes stop working. Confirm with a code from your authenticator app or a backup code.",
    label: "Make new codes",
    busy: "Making codes...",
  },
  off: {
    title: "Turn off two-step verification?",
    message: "Signing in will no longer ask for a code from your app. Confirm with a code from your authenticator app or a backup code.",
    label: "Turn off",
    busy: "Turning off...",
  },
};

/** New backup codes or turning two-step off, either proven by a second factor first. */
function TwoStepCodeDialog({
  asked,
  onDone,
  onCancel,
  onOff,
  returnFocusTo,
}: {
  asked: Asked;
  /** With the new codes, or null once two-step is off. */
  onDone: (codes: string[] | null) => void;
  onCancel: () => void;
  /** Called when it turns out two-step is already off. */
  onOff: () => void;
  /** Where focus goes on close once the control that opened it is gone. */
  returnFocusTo: () => HTMLElement | null;
}) {
  const [draft, setDraft] = useState<FactorDraft>({ mode: "totp", value: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AuthErrorCopy | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const copy = ASKED_COPY[asked];

  const submit = async (typed: FactorDraft) => {
    if (busy || !factorReady(typed)) return;
    setBusy(true);
    setError(null);
    try {
      if (asked === "codes") onDone((await api.regenerateBackupCodes(factorOf(typed))).backup_codes);
      else {
        await api.turnOffTwoStep(factorOf(typed));
        onDone(null);
      }
      return;
    } catch (err) {
      const refused = codeOf(err);
      setError(codeRefusalOf(err));
      if (refused === "authenticator_unreadable") setDraft({ mode: "backup", value: "" });
      else if (refused === "code_invalid") setDraft({ ...typed, value: "" });
      if (refused === "two_step_off") onOff();
    }
    setBusy(false);
    inputRef.current?.focus();
  };

  return (
    <ConfirmDialog
      open
      title={copy.title}
      message={copy.message}
      confirmLabel={busy ? copy.busy : copy.label}
      destructive={asked === "off"}
      confirmDisabled={!factorReady(draft)}
      busy={busy}
      onConfirm={() => void submit(draft)}
      onCancel={onCancel}
      returnFocusTo={returnFocusTo}
    >
      <div className="mt-4 flex flex-col gap-3">
        <SecondFactorField
          id="two-step-confirm-code"
          inputRef={inputRef}
          draft={draft}
          onDraftChange={setDraft}
          onSubmit={(typed) => void submit(typed)}
          busy={busy}
          invalid={error !== null}
          describedBy={error ? "two-step-confirm-error" : undefined}
          autoFocus
        />
        {error && <AuthAlert error={error} id="two-step-confirm-error" />}
      </div>
    </ConfirmDialog>
  );
}
