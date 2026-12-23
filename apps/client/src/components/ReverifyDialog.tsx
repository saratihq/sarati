"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import * as api from "@/api/client";
import { codeOf } from "@/components/EmailedCode";
import { AuthAlert } from "@/components/LocalAuthForm";
import { SecondFactorField } from "@/components/SecondFactorField";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { InlineError } from "@/components/ui/inline-error";
import { ProviderButtons } from "@/components/ProviderButtons";
import { ProviderMark } from "@/components/ProviderMarks";
import { authErrorOf, codeRefusalOf, ownerAsk, type AuthErrorCopy } from "@/lib/authErrors";
import { beginProviderFlow, type FlowBack } from "@/lib/providerFlow";
import { canEmailReset, offerResetEmail, resetHrefFor } from "@/lib/resetEmail";
import { factorOf, factorReady, type FactorDraft } from "@/lib/secondFactor";
import { continueWith } from "@/lib/signInProviders";
import { useRetryHandBack } from "@/lib/useRetryHandBack";

interface ReverifyDialogProps {
  open: boolean;
  /** What is waiting on it, in one sentence. */
  why: string;
  /** Where a provider round trip, or an emailed reset, comes back to. */
  returnTo: string;
  /** Where a provider round trip that fails goes back to, when it began outside Settings. */
  back?: FlowBack;
  onConfirmed: () => void;
  onCancel: () => void;
  /** Where focus goes on close, when the control that opened it is gone. */
  returnFocusTo?: () => HTMLElement | null | undefined;
}

type Otherwise = { via: "reset"; email: string } | { via: "owner"; ask: string };

/** The ways this account can confirm it's you here. */
interface Ways {
  password: boolean;
  providers: api.SignInProvider[];
  /** Where neither confirms it, or its password is forgotten: an emailed reset, or an owner's help. */
  otherwise: Otherwise;
}

type Load =
  | { kind: "loading" }
  | { kind: "failed"; message: string }
  | { kind: "ready"; ways: Ways }
  | { kind: "two-step" };

/** How this account confirms it's you: once two-step verification is on, only by a code. */
async function waysToConfirm(): Promise<Ways | null> {
  const [status, me] = await Promise.all([api.getLocalAuthStatus(), api.authMe()]);
  if (me.sign_in.two_step.on) return null;
  return {
    password: status.enabled && me.sign_in.password,
    providers: status.providers.filter((provider) => me.sign_in.providers[provider]?.connected),
    // A session signed out here may have no way back in, so it is never told to sign in again.
    otherwise: canEmailReset(status, me)
      ? { via: "reset", email: me.user.email }
      : { via: "owner", ask: ownerAsk(status.enabled, me.sign_in.password) },
  };
}

const CANT_CONFIRM = "This sign-in can't confirm it's you in place.";

function otherwiseCopy(otherwise: Otherwise): string {
  if (otherwise.via === "reset") return `${CANT_CONFIRM} We can email you a code to set your password instead.`;
  return `${CANT_CONFIRM} Ask an owner of this Sarati to ${otherwise.ask}.`;
}

/** Why a password didn't confirm it's you. */
function passwordRefusalOf(err: unknown): string {
  const code = codeOf(err);
  if (code === "invalid_credentials") return "That isn't your password.";
  if (err instanceof api.ApiError && err.status === 429) return authErrorOf(err).body;
  return err instanceof Error ? err.message : "Couldn't confirm it's you";
}

const CODE_ID = "reverify-code";
const CODE_ERROR_ID = "reverify-code-error";

/** Confirming it's you by a code from the authenticator app, or a backup code. */
function useCodeWay(onConfirmed: () => void) {
  const [draft, setDraft] = useState<FactorDraft>({ mode: "totp", value: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AuthErrorCopy | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const submit = async (typed: FactorDraft) => {
    if (busy || !factorReady(typed)) return;
    setBusy(true);
    setError(null);
    try {
      await api.reverifySecondFactor(factorOf(typed));
      return onConfirmed();
    } catch (e) {
      const refused = codeOf(e);
      setError(codeRefusalOf(e));
      if (refused === "authenticator_unreadable") setDraft({ mode: "backup", value: "" });
      else if (refused === "code_invalid") setDraft({ ...typed, value: "" });
    }
    setBusy(false);
    inputRef.current?.focus();
  };

  return { draft, setDraft, busy, error, inputRef, submit };
}

function confirmLabelOf(viaProvider: api.SignInProvider | undefined, resets: boolean, busy: boolean): string {
  if (resets) return "Email me a code";
  if (viaProvider) return busy ? "Redirecting..." : continueWith(viaProvider);
  return busy ? "Confirming..." : "Confirm";
}

/** Confirms it's you in place when the last sign-in was over 10 minutes ago: by a code from the authenticator app or a backup code once two-step verification is on, otherwise by password or a round trip to a connected provider. */
export function ReverifyDialog(props: ReverifyDialogProps) {
  // Its state mounts fresh on every open, as the dialog's does.
  if (!props.open) return null;
  return <ReverifyBody {...props} />;
}

function ReverifyBody({ why, returnTo, back, onConfirmed, onCancel, returnFocusTo }: ReverifyDialogProps) {
  const router = useRouter();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const code = useCodeWay(onConfirmed);
  const body = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLElement | null>(null);
  const retry = useRetryHandBack(load.kind !== "failed", () => dialog.current);

  const read = useCallback(async () => {
    try {
      const ways = await waysToConfirm();
      setLoad(ways ? { kind: "ready", ways } : { kind: "two-step" });
    } catch (e) {
      setLoad({ kind: "failed", message: e instanceof Error ? e.message : "Couldn't check how you sign in" });
    }
  }, []);

  useEffect(() => {
    // Mount data-fetch: read() setStates only after its await, so it is a real effect.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void read();
  }, [read]);

  const ways = load.kind === "ready" ? load.ways : null;

  const withPassword = async () => {
    if (busy || !password) return;
    setBusy(true);
    setError(null);
    try {
      await api.reverifyPassword(password);
      onConfirmed();
    } catch (e) {
      setBusy(false);
      if (codeOf(e) === "reverify_with_second_factor") {
        setLoad({ kind: "loading" });
        return void read();
      }
      setError(passwordRefusalOf(e));
    }
  };

  const withProvider = async (provider: api.SignInProvider) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await beginProviderFlow(provider, { purpose: "reverify", returnTo, back });
    } catch (e) {
      setError(e instanceof Error ? e.message : `${continueWith(provider)} couldn't start. Try again.`);
      setBusy(false);
    }
  };

  // Without a password the first connected provider is the dialog's action, and any other is listed in it.
  const [first, ...others] = ways?.providers ?? [];
  const viaProvider = ways?.password ? undefined : first;
  const listed = ways?.password ? ways.providers : others;
  const otherwise = ways !== null && !ways.password && first === undefined ? ways.otherwise : null;
  const resets = otherwise?.via === "reset";
  const forgotten = ways?.password ? ways.otherwise : null;
  // A password refused where no reset can be emailed and no provider confirms it leaves only an owner's help.
  const stuckAsk = error !== null && forgotten?.via === "owner" && first === undefined ? forgotten.ask : null;
  const confirm = () => {
    if (otherwise?.via === "reset") {
      offerResetEmail(otherwise.email);
      router.push(resetHrefFor(returnTo));
      return;
    }
    void (viaProvider ? withProvider(viaProvider) : withPassword());
  };

  if (load.kind === "two-step") {
    return (
      <ConfirmDialog
        open
        title="Confirm it's you"
        message={`${why} Your last sign-in was more than 10 minutes ago, so enter a code from your authenticator app or a backup code.`}
        confirmLabel={code.busy ? "Confirming..." : "Confirm"}
        confirmDisabled={!factorReady(code.draft)}
        busy={code.busy}
        onConfirm={() => void code.submit(code.draft)}
        onCancel={onCancel}
        returnFocusTo={returnFocusTo}
      >
        <div className="mt-4 flex flex-col gap-3">
          <SecondFactorField
            id={CODE_ID}
            inputRef={code.inputRef}
            draft={code.draft}
            onDraftChange={code.setDraft}
            onSubmit={(typed) => void code.submit(typed)}
            busy={code.busy}
            invalid={code.error !== null}
            describedBy={code.error ? CODE_ERROR_ID : undefined}
            autoFocus
          />
          {code.error && <AuthAlert error={code.error} id={CODE_ERROR_ID} />}
        </div>
      </ConfirmDialog>
    );
  }

  return (
    <ConfirmDialog
      open
      title="Confirm it's you"
      message={`${why} Your last sign-in was more than 10 minutes ago.`}
      confirmLabel={confirmLabelOf(viaProvider, resets, busy)}
      confirmIcon={viaProvider && <ProviderMark provider={viaProvider} />}
      confirmDisabled={ways === null || (otherwise !== null && !resets) || (ways.password && !password)}
      busy={busy}
      onConfirm={confirm}
      onCancel={onCancel}
      returnFocusTo={returnFocusTo}
    >
      <div ref={body} className="mt-4 flex flex-col gap-2">
        {load.kind === "loading" && (
          <p role="status" className="text-xs m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
            Checking how you sign in...
          </p>
        )}
        {load.kind === "failed" && (
          <InlineError
            message={load.message}
            retry={{
              handBack: retry,
              load: () => {
                dialog.current = body.current?.closest<HTMLElement>('[role="dialog"]') ?? null;
                return read();
              },
            }}
          />
        )}
        {ways?.password && (
          <div className="grid grid-cols-[1fr_auto] items-center gap-y-1.5">
            <label htmlFor="reverify-password" className="text-xs font-medium" style={{ color: "var(--orchestr-ink-muted)" }}>
              Password
            </label>
            <input
              id="reverify-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter") return;
                e.preventDefault();
                void withPassword();
              }}
              autoComplete="current-password"
              autoFocus
              aria-invalid={error !== null}
              aria-describedby={error ? "reverify-error" : undefined}
              className="col-span-2 row-start-2 w-full py-2 px-3 rounded-lg text-sm outline-none"
              style={{
                background: "var(--orchestr-accent-tint)",
                border: "1px solid var(--orchestr-line)",
                color: "var(--orchestr-ink)",
              }}
            />
            {forgotten?.via === "reset" && (
              <Link
                href={resetHrefFor(returnTo)}
                aria-disabled={busy || undefined}
                onClick={(e) => {
                  // What this guards runs once the password in flight is right, so it isn't left meanwhile.
                  if (busy) return e.preventDefault();
                  offerResetEmail(forgotten.email);
                }}
                className="col-start-2 row-start-1 text-xs hover:underline underline-offset-2"
                style={{ color: "var(--orchestr-ink-muted)" }}
              >
                Forgot password?
              </Link>
            )}
          </div>
        )}
        {listed.length > 0 && (
          <div className="mt-2">
            <p className="text-[11px] m-0 mb-2" style={{ color: "var(--orchestr-ink-subtle)" }}>
              Or confirm with another way you sign in:
            </p>
            <ProviderButtons
              providers={listed}
              onStart={(provider) => beginProviderFlow(provider, { purpose: "reverify", returnTo, back })}
            />
          </div>
        )}
        {otherwise && (
          <p className="text-xs m-0" style={{ color: "var(--orchestr-ink-muted)" }}>
            {otherwiseCopy(otherwise)}
          </p>
        )}
        {error && (
          <p id="reverify-error" role="alert" className="text-xs m-0" style={{ color: "var(--orchestr-danger)" }}>
            {error}
          </p>
        )}
        {stuckAsk && (
          <p className="text-xs m-0" style={{ color: "var(--orchestr-ink-muted)" }}>
            {`Forgotten it? Ask an owner of this Sarati to ${stuckAsk}.`}
          </p>
        )}
      </div>
    </ConfirmDialog>
  );
}
