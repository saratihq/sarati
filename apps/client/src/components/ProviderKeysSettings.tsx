"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Check, ExternalLink } from "lucide-react";
import * as api from "@/api/client";
import type { ComposioUsage, OrgSummary, PlatformKeyName, PlatformKeysResponse, PlatformKeyState } from "@/api/client";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { useFormPrimary } from "@/components/ui/primary-action";
import { RetryRegion } from "@/components/ui/retry-region";
import { ROW_PADDING, SETTINGS_INPUT, SettingsList, SettingsSection, SettingsSkeleton } from "@/components/ui/settings-section";
import { formatDate, formatUtcDay } from "@/lib/format";
import { toast } from "@/lib/toast";
import { SETTINGS_PAGE } from "@/lib/settingsRoutes";
import { refreshComposerAvailability } from "@/lib/useComposerAvailable";

/** What removing each key costs, named plainly so the confirm is a decision and not a shrug. */
function removalMessage(name: PlatformKeyName | undefined, who: string): string {
  if (name === "anthropic_api_key") return `The AI composer turns off for ${who} until a key is added again.`;
  if (name === "composio_webhook_secret") {
    return `Inbound app triggers stop firing for ${who} — deliveries are rejected until a secret is added again.`;
  }
  return `Managed connections turn off for ${who} until a key is added again. Existing connected accounts are kept.`;
}

interface KeyCopy {
  name: PlatformKeyName;
  label: string;
  unlocks: string;
  where: string;
  href: string;
  placeholder: string;
}

/** Exactly these three. A fourth field here is how this becomes a secrets manager, not a settings page. */
const KEYS: KeyCopy[] = [
  {
    name: "composio_api_key",
    label: "Composio API key",
    unlocks: "Turns on managed connections — connect Gmail, Slack and hundreds of other apps without registering your own OAuth app.",
    where: "Get one from the Composio dashboard",
    href: "https://app.composio.dev/developers",
    placeholder: "ak_…",
  },
  {
    name: "composio_webhook_secret",
    label: "Composio webhook secret",
    unlocks:
      "Verifies inbound app triggers — without it, deliveries from Composio are rejected rather than run.",
    where: "Composio dashboard → Settings → Webhooks",
    href: "https://app.composio.dev/developers",
    placeholder: "whsec_…",
  },
  {
    name: "anthropic_api_key",
    label: "Anthropic API key",
    unlocks: "Turns on the AI composer — describe a workflow in words and it builds one on the canvas.",
    where: "Get one from the Anthropic Console",
    href: "https://console.anthropic.com/settings/keys",
    placeholder: "sk-ant-…",
  },
];

const COMPOSIO_KEYS: ReadonlySet<PlatformKeyName> = new Set(["composio_api_key", "composio_webhook_secret"]);

function usageLine(usage: ComposioUsage): { text: string; atLimit: boolean } {
  const resets = formatUtcDay(usage.resets_at);
  if (usage.actions_limit === 0) {
    return { text: `App actions are off on this instance — the count starts again ${resets} (UTC).`, atLimit: true };
  }
  if (usage.actions_used >= usage.actions_limit) {
    return {
      text: `All ${usage.actions_limit} app actions used — steps on one-click accounts stop until ${resets} (UTC).`,
      atLimit: true,
    };
  }
  return {
    text: `You've used ${usage.actions_used} of ${usage.actions_limit} app actions this month · resets ${resets} (UTC)`,
    atLimit: false,
  };
}

function SetChip({ present, label }: { present: boolean; label?: string }) {
  return (
    <span
      className="text-[11px] font-semibold shrink-0 inline-flex items-center gap-1"
      style={{ color: present ? "var(--orchestr-success)" : "var(--orchestr-ink-subtle)" }}
    >
      {present && <Check size={12} />}
      {label ?? (present ? "Set" : "Not set")}
    </span>
  );
}

function KeyText({ title, body, children }: { title: string; body: string; children?: React.ReactNode }) {
  return (
    <div className="min-w-0 flex-1">
      <p className="text-sm font-medium m-0" style={{ color: "var(--orchestr-ink)" }}>
        {title}
      </p>
      <p className="text-xs mt-1 mb-0 leading-relaxed" style={{ color: "var(--orchestr-ink-muted)" }}>
        {body}
      </p>
      {children}
    </div>
  );
}

/** The one Composio row on an instance that provides its own account: nothing to enter, and how much of this month's allowance is used. */
function InstanceComposioRow({ usage }: { usage: ComposioUsage | null }) {
  const line = usage ? usageLine(usage) : null;
  return (
    <div className={ROW_PADDING} data-testid="instance-composio">
      <div className="flex items-start justify-between gap-3">
        <KeyText
          title="Managed connections (Composio)"
          body="This instance connects Gmail, Slack and hundreds of other apps through its own Composio account — there is nothing to add here."
        />
        <SetChip present label="Provided by this instance" />
      </div>
      {line && (
        <p className="text-xs mt-3 mb-0" style={{ color: line.atLimit ? "var(--orchestr-warning)" : "var(--orchestr-ink-subtle)" }}>
          {line.text}
        </p>
      )}
      {usage && usage.trigger_events > 0 && (
        <p className="text-[11px] mt-1 mb-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
          {`${usage.trigger_events} app trigger ${usage.trigger_events === 1 ? "event" : "events"} received this month`}
        </p>
      )}
    </div>
  );
}

interface KeyRowProps {
  copy: KeyCopy;
  row: PlatformKeyState;
  canManage: boolean;
  open: boolean;
  anotherOpen: boolean;
  onOpen: () => void;
  onClose: () => void;
  onSave: (value: string) => Promise<boolean>;
  onRemove: () => void;
}

function KeyRow({ copy, row, canManage, open, anotherOpen, onOpen, onClose, onSave, onRemove }: KeyRowProps) {
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const commit = useFormPrimary(open);
  const opener = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(open);

  useEffect(() => {
    if (wasOpen.current && !open && !anotherOpen) opener.current?.focus();
    wasOpen.current = open;
  }, [open, anotherOpen]);

  const close = () => {
    setDraft("");
    onClose();
  };

  const save = async () => {
    if (!draft.trim() || saving) return;
    setSaving(true);
    if (await onSave(draft.trim())) setDraft("");
    setSaving(false);
  };

  return (
    <div className={ROW_PADDING}>
      <div className="flex items-start justify-between gap-3">
        <KeyText title={copy.label} body={copy.unlocks}>
          {row.present && row.updated_at && (
            <p className="text-[11px] mt-2 mb-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
              {`Updated ${formatDate(row.updated_at)}`}
            </p>
          )}
        </KeyText>
        <SetChip present={row.present} />
      </div>

      {open ? (
        <form
          className="mt-4 flex items-center gap-2 max-[560px]:flex-wrap"
          onFocus={commit.onFocus}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !saving) close();
          }}
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <input
            type="password"
            value={draft}
            autoFocus
            onChange={(e) => setDraft(e.target.value)}
            placeholder={copy.placeholder}
            maxLength={4096}
            aria-label={copy.label}
            autoComplete="off"
            className={`${SETTINGS_INPUT} flex-1 font-mono !text-xs max-[560px]:basis-full`}
          />
          <Button type="button" variant="ghost" size="sm" disabled={saving} focusableWhenDisabled onClick={close} className="max-[560px]:ml-auto">
            Cancel
          </Button>
          <Button type="submit" variant={commit.variant} size="sm" disabled={!draft.trim()} pending={saving}>
            {saving ? "Saving…" : "Save"}
          </Button>
        </form>
      ) : (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          {canManage && (
            <div className="flex items-center gap-2">
              <Button
                ref={opener}
                variant="secondary"
                size="sm"
                aria-label={row.present ? `Replace the ${copy.label}` : `Add key for the ${copy.label}`}
                onClick={onOpen}
              >
                {row.present ? "Replace" : "Add key"}
              </Button>
              {row.present && (
                <Button variant="ghost" size="sm" aria-label={`Remove the ${copy.label}`} onClick={onRemove}>
                  Remove
                </Button>
              )}
            </div>
          )}
          <a
            href={copy.href}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex items-center gap-1 text-[11px] no-underline hover:underline ml-auto rounded outline-none focus-visible:ring-2 focus-visible:ring-[var(--orchestr-ai)]"
            style={{ color: "var(--orchestr-ink-muted)" }}
          >
            {copy.where}
            <ExternalLink size={11} aria-hidden />
          </a>
        </div>
      )}
    </div>
  );
}

/** Provider keys — `org`'s, which everyone in it uses, or your own when `org` is null. Write-only: the server says whether a key is stored, never what it is. */
export default function ProviderKeysSettings({ org, id }: { org: OrgSummary | null; id: string }) {
  const workspace = org?.id ?? null;
  const [state, setState] = useState<PlatformKeysResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<PlatformKeyName | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<KeyCopy | null>(null);

  const load = useCallback(async () => {
    try {
      setState(await api.listPlatformKeys(workspace));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load the provider keys");
    }
  }, [workspace]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the mount fetch; state is set after its await
    void load();
  }, [load]);

  const save = async (key: KeyCopy, value: string): Promise<boolean> => {
    try {
      await api.setPlatformKey(key.name, value, workspace);
      setEditing((current) => (current === key.name ? null : current));
      await load();
      refreshComposerAvailability();
      toast.success(`${key.label} saved — it takes effect immediately.`);
      return true;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : `Could not save the ${key.label}`);
      return false;
    }
  };

  const remove = async (key: KeyCopy) => {
    setConfirmRemove(null);
    try {
      await api.clearPlatformKey(key.name, workspace);
      await load();
      refreshComposerAvailability();
      toast.success(`${key.label} removed.`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : `Could not remove the ${key.label}`);
    }
  };

  const canManage = state?.can_manage ?? false;
  const byInstance = state?.keys.composio_api_key.managed_by_instance ?? false;
  const editable = byInstance ? KEYS.filter((key) => !COMPOSIO_KEYS.has(key.name)) : KEYS;

  return (
    <SettingsSection
      id={id}
      title="Provider keys"
      description={
        org
          ? `Optional keys for ${org.name} — everyone in it uses these. Everything else works without them, and a key added here takes effect straight away, nothing to restart.`
          : "Optional keys of your own, used whenever you work outside an organization. Everything else works without them, and a key you add here takes effect straight away — nothing to restart."
      }
    >
      {org && state && !canManage && (
        <p className="text-xs leading-relaxed rounded-lg px-3 py-2 mb-4" style={{ background: "var(--orchestr-info-tint)", color: "var(--orchestr-ink)" }}>
          {`Only an owner or admin of ${org.name} can change these. Your own keys are under `}
          <Link href={`${SETTINGS_PAGE.keys}#provider-keys`} className="underline underline-offset-2" style={{ color: "var(--orchestr-ink)" }}>
            Keys
          </Link>
          .
        </p>
      )}
      <RetryRegion error={error} onRetry={load}>
        {state === null ? (
          <SettingsSkeleton label="Loading the provider keys" rows={3} />
        ) : (
          <SettingsList>
            {byInstance && <InstanceComposioRow usage={state.composio_usage} />}
            {editable.map((key) => (
              <KeyRow
                key={key.name}
                copy={key}
                row={state.keys[key.name]}
                canManage={canManage}
                open={editing === key.name}
                anotherOpen={editing !== null && editing !== key.name}
                onOpen={() => setEditing(key.name)}
                onClose={() => setEditing(null)}
                onSave={(value) => save(key, value)}
                onRemove={() => setConfirmRemove(key)}
              />
            ))}
          </SettingsList>
        )}
      </RetryRegion>

      <ConfirmDialog
        open={confirmRemove !== null}
        title={`Remove the ${confirmRemove?.label ?? "key"}?`}
        message={removalMessage(confirmRemove?.name, org ? org.name : "you")}
        confirmLabel="Remove"
        destructive
        onConfirm={() => confirmRemove && void remove(confirmRemove)}
        onCancel={() => setConfirmRemove(null)}
      />
    </SettingsSection>
  );
}
