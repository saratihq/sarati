"use client";

import { useCallback, useEffect, useRef, useState, type ComponentProps } from "react";
import Link from "next/link";
import { LockKeyhole } from "lucide-react";
import * as api from "@/api/client";
import { AuthAlert } from "@/components/LocalAuthForm";
import { lengthBlocker, PasswordField } from "@/components/PasswordField";
import { Button } from "@/components/ui/button";
import { useFormPrimary } from "@/components/ui/primary-action";
import { SettingsFailedRow, SettingsRowHeader } from "@/components/ui/settings-row";
import { ROW_PADDING, SettingsSkeletonRow } from "@/components/ui/settings-section";
import { authErrorOf, NEW_PASSWORD_CODES, type AuthErrorCopy } from "@/lib/authErrors";
import { confirmEmailHref } from "@/lib/confirmEmail";
import { readLocalSession } from "@/lib/localSession";
import { canEmailReset, offerResetEmail, resetHrefFor } from "@/lib/resetEmail";
import { SETTINGS_PAGE } from "@/lib/settingsRoutes";
import { toast } from "@/lib/toast";
import { useRetryHandBack } from "@/lib/useRetryHandBack";
import { ReverifyDialog } from "./ReverifyDialog";

const ERROR_ID = "password-settings-error";
const RESET_HREF = resetHrefFor(SETTINGS_PAGE.security);

interface Loaded {
  /** The address the account holds, offered to a reset. */
  email: string;
  hasPassword: boolean;
  /** Signs in only through this instance's identity provider, so it can't have a password here. */
  followsProvider: boolean;
  /** Whether a forgotten password can be reset by a code emailed to the account. */
  resettable: boolean;
  /** Whether it could be, once the account confirms the address an invite only vouched for. */
  confirmFirst: boolean;
}

/** The field a refusal is about, if it is about one. */
function fieldOf(code: string | undefined): "current-password" | "new-password" | undefined {
  if (code === "current_password_invalid" || code === "current_password_required") return "current-password";
  return NEW_PASSWORD_CODES.has(code ?? "") ? "new-password" : undefined;
}

function RowHeader(props: Omit<ComponentProps<typeof SettingsRowHeader>, "icon" | "label">) {
  return <SettingsRowHeader icon={<LockKeyhole size={16} />} label="Password" {...props} />;
}

/** Security → Password: change the account's password with the current one, or add a first one after confirming it's you, read again at each new `version`. Hidden where passwords are off or the session isn't Sarati's. */
export default function PasswordSettings({ version = 0, onChanged }: { version?: number; onChanged?: () => void }) {
  // null until it is known whether this account has a password; undefined when the row is hidden.
  const [loaded, setLoaded] = useState<Loaded | null | undefined>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState("");
  const [fresh, setFresh] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ copy: AuthErrorCopy; code?: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const openButton = useRef<HTMLButtonElement>(null);
  const refocusOpen = useRef(false);
  const focusNext = useRef<string | null>(null);
  const commit = useFormPrimary(open);
  const row = useRef<HTMLDivElement>(null);
  const retry = useRetryHandBack(!loadFailed, () => row.current);

  const load = useCallback(async () => {
    try {
      if (!readLocalSession()) {
        setLoadFailed(false);
        return setLoaded(undefined);
      }
      const [status, me] = await Promise.all([api.getLocalAuthStatus(), api.authMe()]);
      setLoadFailed(false);
      setLoaded(
        status.enabled
          ? {
              email: me.user.email,
              hasPassword: me.sign_in.password,
              followsProvider: api.followsProvider(me.sign_in),
              resettable: canEmailReset(status, me),
              confirmFirst: status.password_reset && me.email_vouched,
            }
          : undefined,
      );
    } catch {
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the mount fetch, again at each new `version`; a sign-in this instance didn't issue hides the row at once
    void load();
  }, [load, version]);

  useEffect(() => {
    if (open || !refocusOpen.current) return;
    refocusOpen.current = false;
    openButton.current?.focus();
  }, [open]);

  useEffect(() => {
    const field = focusNext.current && document.getElementById(focusNext.current);
    if (!field) return;
    focusNext.current = null;
    field.focus();
  });

  if (loadFailed) {
    return (
      <SettingsFailedRow
        ref={row}
        icon={<LockKeyhole size={16} />}
        label="Password"
        detail="Couldn't load your password settings"
        retrying={retry.retrying}
        onRetry={() => void retry.run(load)}
      />
    );
  }
  if (loaded === undefined) return null;
  if (loaded === null) return <SettingsSkeletonRow label="Loading your password" />;
  if (loaded.followsProvider) {
    return (
      <div ref={row} className={ROW_PADDING}>
        <RowHeader detail="You sign in through your organization's identity provider, so there's no password to set here" />
      </div>
    );
  }
  const { email, hasPassword, resettable, confirmFirst } = loaded;

  const close = () => {
    refocusOpen.current = true;
    setOpen(false);
    setCurrent("");
    setFresh("");
    setError(null);
  };

  const blocker = hasPassword && !current ? "Enter your current password" : !fresh ? "Enter a new password" : lengthBlocker(fresh);

  const save = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (blocker || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.changePassword({ ...(hasPassword ? { current_password: current } : {}), new_password: fresh });
      toast.success(hasPassword ? "Password changed" : "Password set", "Every other device signed in to your account was signed out.");
      close();
      onChanged?.();
      await load();
    } catch (err) {
      const code = err instanceof api.ApiError ? err.code : undefined;
      if (code === "reauth_required") return setConfirming(true);
      setError({ copy: authErrorOf(err), code });
      focusNext.current = fieldOf(code) ?? null;
      if (code === "current_password_required") await load();
    } finally {
      setBusy(false);
    }
  };

  const onCurrent = fieldOf(error?.code) === "current-password";
  const onFresh = fieldOf(error?.code) === "new-password";
  const offerReset = () => offerResetEmail(email);

  return (
    <div ref={row} className={ROW_PADDING}>
      <RowHeader
        detail={hasPassword ? "You can sign in with your email and password" : "Not set — add one to also sign in with your email"}
      >
        {!open && (
          <Button ref={openButton} variant="secondary" size="sm" onClick={() => setOpen(true)}>
            {hasPassword ? "Change password" : "Set a password"}
          </Button>
        )}
      </RowHeader>

      {open && (
        <form
          onSubmit={(e) => void save(e)}
          onFocus={commit.onFocus}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !busy) close();
          }}
          className="mt-4 flex flex-col gap-3"
          aria-busy={busy || undefined}
        >
          {hasPassword && (
            <PasswordField
              id="current-password"
              label="Current password"
              value={current}
              onChange={setCurrent}
              fresh={false}
              readOnly={busy}
              autoFocus
              invalid={onCurrent}
              describedBy={onCurrent ? ERROR_ID : undefined}
              placeholder="Your password now"
              labelAside={
                resettable ? (
                  <Link href={RESET_HREF} onClick={offerReset} className="text-xs hover:underline underline-offset-2" style={{ color: "var(--orchestr-ink-muted)" }}>
                    Forgot password?
                  </Link>
                ) : undefined
              }
            />
          )}
          {hasPassword && confirmFirst && (
            <p className="text-[11px] m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
              {"To reset your password by email, confirm your email first in "}
              <Link href={confirmEmailHref()} className="underline underline-offset-2" style={{ color: "var(--orchestr-ink-muted)" }}>
                Profile
              </Link>
              {"."}
            </p>
          )}
          <PasswordField
            id="new-password"
            label="New password"
            value={fresh}
            onChange={setFresh}
            fresh
            readOnly={busy}
            autoFocus={!hasPassword}
            invalid={onFresh}
            describedBy={onFresh ? ERROR_ID : undefined}
          />
          <p className="text-[11px] m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
            Every other device signed in to your account will be signed out. This one stays signed in.
          </p>
          {error && <AuthAlert error={error.copy} id={ERROR_ID} />}
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" disabled={busy} focusableWhenDisabled onClick={close}>
              Cancel
            </Button>
            <Button type="submit" variant={commit.variant} size="sm" disabled={Boolean(blocker)} pending={busy}>
              {busy ? "Saving..." : hasPassword ? "Change password" : "Set password"}
            </Button>
          </div>
          {blocker && (
            <p className="text-[11px] m-0 text-right" style={{ color: "var(--orchestr-ink-subtle)" }}>
              {blocker}
            </p>
          )}
        </form>
      )}

      <ReverifyDialog
        open={confirming}
        why={hasPassword ? "Changing your password needs you to confirm it's you." : "Setting a password needs you to confirm it's you."}
        returnTo={SETTINGS_PAGE.security}
        onConfirmed={() => {
          setConfirming(false);
          void save();
        }}
        onCancel={() => setConfirming(false)}
      />
    </div>
  );
}
