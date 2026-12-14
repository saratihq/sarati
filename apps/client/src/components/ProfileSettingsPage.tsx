"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { useRouter } from "next/navigation";
import { Mail, SlidersHorizontal } from "lucide-react";
import * as api from "@/api/client";
import { CHANGE_EMAIL_FLAG, ChangeEmailDialog } from "@/components/ChangeEmailDialog";
import { AuthAlert } from "@/components/LocalAuthForm";
import { Button } from "@/components/ui/button";
import { useFormPrimary } from "@/components/ui/primary-action";
import { RetryRegion } from "@/components/ui/retry-region";
import { SettingsRowHeader } from "@/components/ui/settings-row";
import {
  ROW_PADDING,
  SETTINGS_INPUT,
  SettingsCard,
  SettingsList,
  SettingsPageHead,
  SettingsSection,
  SettingsSkeleton,
} from "@/components/ui/settings-section";
import type { AuthErrorCopy } from "@/lib/authErrors";
import { profileErrorOf } from "@/lib/profileErrors";
import { takeResumeFlag } from "@/lib/resumeFlag";
import { toast } from "@/lib/toast";
import { useDocumentTitle } from "@/lib/useDocumentTitle";
import { useRetryHandBack } from "@/lib/useRetryHandBack";
import { useAuth } from "@/store/useAuth";
import { activeOrgOf, useOrgs } from "@/store/useOrgs";

const CONNECTIONS = "/integrations?picker=0";
const NAME_ID = "profile-name";
const NAME_ERROR_ID = "profile-name-error";
const SUBTLE = { color: "var(--orchestr-ink-subtle)" } as const;

/** Whether this account can change its email here, and why not when it can't. */
type EmailChange = "open" | "no_mail" | "follows_provider";

const emailChangeOf = (status: api.LocalAuthStatus, me: api.MeResponse): EmailChange => {
  if (!status.email_delivery) return "no_mail";
  return api.followsProvider(me.sign_in) ? "follows_provider" : "open";
};

const EMAIL_FIXED: Record<Exclude<EmailChange, "open">, string> = {
  no_mail: "Changing it needs this Sarati to send email. Ask whoever runs it to set that up.",
  follows_provider: "Your organization's identity provider sets it each time you sign in. Change it there.",
};

const patchUser = (patch: Partial<api.AuthUser>) => useAuth.setState((s) => ({ user: s.user && { ...s.user, ...patch } }));

function Tile({ strong, children }: { strong?: boolean; children: ReactNode }) {
  return (
    <div
      aria-hidden
      className="w-10 h-10 rounded-lg flex items-center justify-center shrink-0 text-sm font-semibold max-[560px]:hidden"
      style={
        strong
          ? { background: "var(--orchestr-accent-tint-strong)", color: "var(--orchestr-ink)" }
          : { background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink-muted)" }
      }
    >
      {children}
    </div>
  );
}

function IdentityRow({
  ref,
  tile,
  strong,
  label,
  value,
  note,
  failed,
  action,
}: {
  ref?: Ref<HTMLDivElement>;
  tile: ReactNode;
  strong?: boolean;
  label: string;
  value: string;
  /** One line under the value; an alert in the danger color when `failed`. */
  note?: string;
  failed?: boolean;
  action?: ReactNode;
}) {
  return (
    <div ref={ref} className={`${ROW_PADDING} flex flex-wrap items-center gap-x-4 gap-y-2.5`}>
      <Tile strong={strong}>{tile}</Tile>
      <div className="flex-[1_1_200px] min-w-0">
        <p className="text-xs m-0" style={SUBTLE}>
          {label}
        </p>
        <p className="text-sm mt-0.5 mb-0 break-words" style={{ color: "var(--orchestr-ink)" }}>
          {value}
        </p>
        {note && (
          <p
            role={failed ? "alert" : undefined}
            className="text-[11px] mt-1 mb-0"
            style={failed ? { color: "var(--orchestr-danger)" } : SUBTLE}
          >
            {note}
          </p>
        )}
      </div>
      {action}
    </div>
  );
}

function NameForm({ name, tile, onDone }: { name: string; tile: string; onDone: () => void }) {
  const [draft, setDraft] = useState(name);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<AuthErrorCopy | null>(null);
  const commit = useFormPrimary(true);
  const typed = draft.trim();

  const save = async () => {
    if (!typed || saving) return;
    if (typed === name) return onDone();
    setSaving(true);
    setError(null);
    try {
      const saved = await api.renameAccount(typed);
      patchUser({ name: saved.name });
      toast.success("Name saved");
      onDone();
    } catch (err) {
      setError(profileErrorOf(err));
      setSaving(false);
    }
  };

  return (
    <form
      className={`${ROW_PADDING} flex flex-wrap items-start gap-x-4 gap-y-2.5`}
      onFocus={commit.onFocus}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !saving) onDone();
      }}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      aria-busy={saving || undefined}
    >
      <Tile strong>{tile}</Tile>
      <div className="flex-[1_1_200px] min-w-0 flex flex-col gap-2">
        <label htmlFor={NAME_ID} className="text-xs m-0" style={SUBTLE}>
          Name
        </label>
        <input
          id={NAME_ID}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          readOnly={saving}
          maxLength={api.MAX_NAME_LENGTH}
          autoComplete="name"
          autoFocus
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? NAME_ERROR_ID : undefined}
          className={SETTINGS_INPUT}
        />
        {error && <AuthAlert error={error} id={NAME_ERROR_ID} />}
        <div className="flex items-center justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onDone}>
            Cancel
          </Button>
          <Button type="submit" variant={commit.variant} size="sm" disabled={!typed || saving}>
            {saving ? "Saving..." : "Save"}
          </Button>
        </div>
      </div>
    </form>
  );
}

function NameRow({ name }: { name: string }) {
  const [editing, setEditing] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  const tile = name.charAt(0).toUpperCase() || "?";

  useEffect(() => {
    if (editing || !refocus.current) return;
    refocus.current = false;
    opener.current?.focus();
  }, [editing]);

  if (editing) {
    return (
      <NameForm
        name={name}
        tile={tile}
        onDone={() => {
          refocus.current = true;
          setEditing(false);
        }}
      />
    );
  }
  return (
    <IdentityRow
      tile={tile}
      strong
      label="Name"
      value={name}
      action={
        <Button ref={opener} variant="secondary" size="sm" aria-label="Edit name" onClick={() => setEditing(true)}>
          Edit
        </Button>
      }
    />
  );
}

function EmailRow({
  email,
  change,
  failed,
  onRecheck,
  onChanged,
}: {
  email: string;
  /** Null until it is known. */
  change: EmailChange | null;
  /** Whether reading it failed. */
  failed: boolean;
  /** Reads again whether this account can change its email here. */
  onRecheck: () => Promise<void>;
  onChanged: (email: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const recheck = useRetryHandBack(change !== null, () => row.current);

  useEffect(() => {
    if (change === null || !takeResumeFlag(CHANGE_EMAIL_FLAG) || change !== "open") return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a confirm-it's-you round trip comes back to the change it interrupted
    setOpen(true);
  }, [change]);

  const changed = (to: string) => {
    setOpen(false);
    onChanged(to);
  };

  const shared = { ref: row, tile: <Mail size={16} />, label: "Email", value: email };
  if (change === null && failed) {
    return (
      <IdentityRow
        {...shared}
        note="Couldn't check whether you can change it"
        failed
        action={
          <Button
            variant="secondary"
            size="sm"
            aria-disabled={recheck.retrying || undefined}
            className="aria-disabled:opacity-50 aria-disabled:cursor-wait"
            onClick={() => !recheck.retrying && void recheck.run(onRecheck)}
          >
            {recheck.retrying ? "Retrying…" : "Retry"}
          </Button>
        }
      />
    );
  }
  if (change === null) {
    return (
      <IdentityRow
        {...shared}
        action={
          <span
            role="status"
            aria-label="Checking whether you can change your email"
            className="h-8 w-[68px] rounded-lg animate-pulse"
            style={{ background: "var(--orchestr-accent-tint)" }}
          />
        }
      />
    );
  }
  if (change !== "open") return <IdentityRow {...shared} note={EMAIL_FIXED[change]} />;
  return (
    <>
      <IdentityRow
        {...shared}
        action={
          <Button ref={opener} variant="secondary" size="sm" aria-label="Change email" onClick={() => setOpen(true)}>
            Change
          </Button>
        }
      />
      <ChangeEmailDialog
        open={open}
        onChanged={changed}
        onClose={() => setOpen(false)}
        onUnavailable={() => void recheck.run(onRecheck, null)}
        returnFocusTo={opener}
      />
    </>
  );
}

function Identity() {
  const user = useAuth((s) => s.user);
  const [change, setChange] = useState<EmailChange | null>(null);
  const [meFailed, setMeFailed] = useState(false);
  const [checkFailed, setCheckFailed] = useState(false);

  const load = useCallback(() => {
    const me = api.authMe().then((read) => {
      useAuth.setState({ user: read.user });
      return read;
    });
    const shown = me.then(
      () => setMeFailed(false),
      () => setMeFailed(true),
    );
    const checked = Promise.all([api.getLocalAuthStatus(), me]).then(
      ([status, read]) => {
        setChange(emailChangeOf(status, read));
        setCheckFailed(false);
      },
      () => setCheckFailed(true),
    );
    return { shown, checked };
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const retryPage = () => {
    setCheckFailed(false);
    return load().shown;
  };

  const emailChanged = (email: string) => {
    patchUser({ email });
    toast.success("Email changed", `You sign in with ${email} from now on.`);
    void load();
  };

  return (
    <RetryRegion error={meFailed && !user ? "Couldn't load your profile" : null} onRetry={retryPage}>
      {user ? (
        <SettingsList>
          <NameRow name={user.name} />
          <EmailRow
            email={user.email}
            change={change}
            failed={checkFailed}
            onRecheck={() => load().checked}
            onChanged={emailChanged}
          />
        </SettingsList>
      ) : (
        <SettingsSkeleton label="Loading your profile" />
      )}
    </RetryRegion>
  );
}

function PersonalWorkspace() {
  const router = useRouter();
  const loaded = useOrgs((s) => s.loaded);
  const active = useOrgs(activeOrgOf);
  const elsewhere = loaded && active && !active.is_personal ? active : null;

  const open = () => {
    if (!elsewhere) return router.push(CONNECTIONS);
    api.setActiveOrgId(null);
    window.location.assign(CONNECTIONS);
  };

  return (
    <SettingsCard>
      <SettingsRowHeader
        icon={<SlidersHorizontal size={16} />}
        label="Connections and environments"
        detail="Your connected accounts, and which account prod, staging and the rest run as."
      >
        <Button variant="secondary" size="sm" onClick={open}>
          {elsewhere ? "Switch and open" : "Open"}
        </Button>
      </SettingsRowHeader>
      {elsewhere && (
        <p className="text-[11px] mt-3 mb-0" style={SUBTLE}>
          {`You're working in ${elsewhere.name}. Opening this switches you to your personal workspace.`}
        </p>
      )}
    </SettingsCard>
  );
}

/** Settings → Profile: who you're signed in as, your name and email to change, and the workspace that's only yours. */
export default function ProfileSettingsPage() {
  useDocumentTitle("Profile", "Settings");
  return (
    <>
      <SettingsPageHead title="Profile" description="Your name, the email you sign in with, and the workspace that's only yours." />
      <SettingsSection id="profile" title="Name and email">
        <Identity />
      </SettingsSection>
      <SettingsSection id="personal-workspace" title="Personal workspace">
        <PersonalWorkspace />
      </SettingsSection>
    </>
  );
}
