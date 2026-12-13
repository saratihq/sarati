"use client";

import { useCallback, useEffect, useState } from "react";
import * as api from "@/api/client";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { InlineError } from "@/components/ui/inline-error";
import { ProviderButtons } from "@/components/ProviderButtons";
import { ProviderMark } from "@/components/ProviderMarks";
import { readLocalSession } from "@/lib/localSession";
import { beginProviderFlow } from "@/lib/providerFlow";
import { continueWith } from "@/lib/signInProviders";

interface ReverifyDialogProps {
  open: boolean;
  /** What is waiting on it, in one sentence. */
  why: string;
  /** Where a provider round trip comes back to. */
  returnTo: string;
  onConfirmed: () => void;
  onCancel: () => void;
  /** Where focus goes on close, when the control that opened it is gone. */
  returnFocusTo?: () => HTMLElement | null | undefined;
  /** Opens a password reset by emailed code, offered when this sign-in can't confirm it's you in place. */
  onReset?: () => void;
}

/** The ways this account can confirm it's you here. */
interface Ways {
  password: boolean;
  providers: api.SignInProvider[];
}

type Load = { kind: "loading" } | { kind: "failed"; message: string } | { kind: "ready"; ways: Ways };

async function waysToConfirm(): Promise<Ways> {
  // Only a Sarati session confirms in place; a Clerk sign-in is confirmed by signing in again.
  if (!readLocalSession()) return { password: false, providers: [] };
  const [status, me] = await Promise.all([api.getLocalAuthStatus(), api.authMe()]);
  return {
    password: status.enabled && me.sign_in.password,
    providers: status.providers.filter((provider) => me.sign_in.providers[provider]?.connected),
  };
}

function confirmLabelOf(viaProvider: api.SignInProvider | undefined, resets: boolean, busy: boolean): string {
  if (resets) return "Email me a code";
  if (viaProvider) return busy ? "Redirecting..." : continueWith(viaProvider);
  return busy ? "Confirming..." : "Confirm";
}

/** Confirms it's you in place, by password or a round trip to a connected provider, when the last sign-in was over 10 minutes ago. */
export function ReverifyDialog(props: ReverifyDialogProps) {
  // Its state mounts fresh on every open, as the dialog's does.
  if (!props.open) return null;
  return <ReverifyBody {...props} />;
}

function ReverifyBody({ why, returnTo, onConfirmed, onCancel, returnFocusTo, onReset }: ReverifyDialogProps) {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const read = useCallback(async () => {
    setLoad({ kind: "loading" });
    try {
      setLoad({ kind: "ready", ways: await waysToConfirm() });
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
      setError(
        e instanceof api.ApiError && e.code === "invalid_credentials"
          ? "That password isn't right. After too many wrong tries, password checks pause for an hour."
          : e instanceof Error
            ? e.message
            : "Couldn't confirm it's you",
      );
      setBusy(false);
    }
  };

  const withProvider = async (provider: api.SignInProvider) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await beginProviderFlow(provider, { purpose: "reverify", returnTo });
    } catch (e) {
      setError(e instanceof Error ? e.message : `${continueWith(provider)} couldn't start. Try again.`);
      setBusy(false);
    }
  };

  // Without a password the first connected provider is the dialog's action, and any other is listed in it.
  const [first, ...others] = ways?.providers ?? [];
  const viaProvider = ways?.password ? undefined : first;
  const listed = ways?.password ? ways.providers : others;
  const neither = ways !== null && !ways.password && first === undefined;
  const resets = neither && onReset !== undefined;
  const confirm = () => {
    if (resets) return onReset?.();
    void (viaProvider ? withProvider(viaProvider) : withPassword());
  };

  return (
    <ConfirmDialog
      open
      title="Confirm it's you"
      message={`${why} Your last sign-in was more than 10 minutes ago.`}
      confirmLabel={confirmLabelOf(viaProvider, resets, busy)}
      confirmIcon={viaProvider && <ProviderMark provider={viaProvider} />}
      confirmDisabled={busy || ways === null || (neither && !resets) || (ways.password && !password)}
      onConfirm={confirm}
      onCancel={onCancel}
      returnFocusTo={returnFocusTo}
    >
      <div className="mt-4 flex flex-col gap-2">
        {load.kind === "loading" && (
          <p role="status" className="text-xs m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
            Checking how you sign in...
          </p>
        )}
        {load.kind === "failed" && <InlineError message={load.message} onRetry={() => void read()} />}
        {ways?.password && (
          <div>
            <label
              htmlFor="reverify-password"
              className="block text-xs mb-1.5 font-medium"
              style={{ color: "var(--orchestr-ink-muted)" }}
            >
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
              className="w-full py-2 px-3 rounded-lg text-sm outline-none"
              style={{
                background: "var(--orchestr-accent-tint)",
                border: "1px solid var(--orchestr-line)",
                color: "var(--orchestr-ink)",
              }}
            />
          </div>
        )}
        {listed.length > 0 && (
          <div className="mt-2">
            <p className="text-[11px] m-0 mb-2" style={{ color: "var(--orchestr-ink-subtle)" }}>
              Or confirm with another way you sign in:
            </p>
            <ProviderButtons
              providers={listed}
              onStart={(provider) => beginProviderFlow(provider, { purpose: "reverify", returnTo })}
            />
          </div>
        )}
        {neither && (
          <p className="text-xs m-0" style={{ color: "var(--orchestr-ink-muted)" }}>
            {resets
              ? "This sign-in can't confirm it's you in place. We can email you a code to set your password instead, or sign out, sign in again, and try within 10 minutes."
              : "This sign-in can't confirm it's you in place. Sign out, sign in again, and try within 10 minutes."}
          </p>
        )}
        {error && (
          <p id="reverify-error" role="alert" className="text-xs m-0" style={{ color: "var(--orchestr-danger)" }}>
            {error}
          </p>
        )}
      </div>
    </ConfirmDialog>
  );
}
