"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Key, Copy, Check, Plus } from "lucide-react";
import * as api from "@/api/client";
import type { ApiKeySummary, IssuedApiKey } from "@/api/client";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { useFormPrimary, usePagePrimary } from "@/components/ui/primary-action";
import { RetryRegion } from "@/components/ui/retry-region";
import { SettingsRowHeader } from "@/components/ui/settings-row";
import { ROW_PADDING, SETTINGS_INPUT, SettingsCard, SettingsList, SettingsSection, SettingsSkeleton } from "@/components/ui/settings-section";
import { ReverifyDialog } from "./ReverifyDialog";
import { formatDate } from "@/lib/format";
import { SETTINGS_PAGE } from "@/lib/settingsRoutes";
import { toast } from "@/lib/toast";

/** Plain-language wording for the scopes the server grants; an unlabelled one shows its raw name. */
const SCOPE_LABELS: Record<string, string> = {
  "workflow:read": "Read workflows",
  "workflow:write": "Create and edit workflows",
  "workflow:deploy": "Publish, promote and merge",
  "run:dry": "Dry runs — reads run for real",
  "run:execute": "Run for real",
  "workflow:invoke": "Call published workflows",
  "connection:read": "See connected accounts",
  "connection:write": "Manage connected accounts",
  "org:manage": "Manage your provider keys (Composio, Anthropic)",
};

const scopeLabel = (scope: string) => SCOPE_LABELS[scope] ?? scope;

function IssuedKey({ issued, onDone }: { issued: IssuedApiKey; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  const copyButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    copyButton.current?.focus();
  }, [issued]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(issued.key);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("Copy failed — select the key and copy it manually");
    }
  };

  return (
    <div className="rounded-lg p-4 mb-3" style={{ background: "var(--orchestr-surface-raised)", border: "1px solid var(--orchestr-success)" }}>
      <p className="text-xs font-medium m-0 mb-2" style={{ color: "var(--orchestr-success)" }}>
        Copy your new key now — you won&apos;t be able to see it again.
      </p>
      <div className="flex items-center gap-2">
        <code
          className="flex-1 min-w-0 text-[11px] font-mono break-all rounded-lg px-2.5 py-2"
          style={{ background: "var(--orchestr-surface)", color: "var(--orchestr-ink)", border: "1px solid var(--orchestr-line)" }}
        >
          {issued.key}
        </code>
        <Button ref={copyButton} variant="secondary" size="sm" onClick={() => void copy()}>
          {copied ? <Check size={13} /> : <Copy size={13} />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <div className="flex justify-end mt-2">
        <Button variant="ghost" size="sm" onClick={onDone}>
          Done
        </Button>
      </div>
    </div>
  );
}

interface CreateFormProps {
  grantable: string[];
  creating: boolean;
  name: string;
  scopes: string[];
  onName: (name: string) => void;
  onScopes: (scopes: string[]) => void;
  onCreate: () => void;
  onCancel: () => void;
}

function CreateForm({ grantable, creating, name, scopes, onName, onScopes, onCreate, onCancel }: CreateFormProps) {
  const commit = useFormPrimary(true);
  const why = !name.trim() ? "Name the key" : scopes.length === 0 ? "Pick at least one thing it may do" : "";
  return (
    <form
      className="mb-3"
      onFocus={commit.onFocus}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !creating) onCancel();
      }}
      onSubmit={(e) => {
        e.preventDefault();
        onCreate();
      }}
    >
      <SettingsCard>
        <label htmlFor="api-key-name" className="block text-xs font-medium mb-1.5" style={{ color: "var(--orchestr-ink-muted)" }}>
          Name
        </label>
        <input
          id="api-key-name"
          value={name}
          autoFocus
          onChange={(e) => onName(e.target.value)}
          placeholder="CI deploy"
          maxLength={100}
          className={SETTINGS_INPUT}
        />
        <fieldset className="border-none p-0 m-0 mt-4 min-w-0">
          <legend className="text-xs mb-2 p-0" style={{ color: "var(--orchestr-ink-muted)" }}>
            What may this key do? A key can only ever do what you pick here.
          </legend>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1">
            {grantable.map((scope) => (
              <label key={scope} className="flex items-center gap-2 text-xs cursor-pointer py-1" style={{ color: "var(--orchestr-ink)" }}>
                <input
                  type="checkbox"
                  checked={scopes.includes(scope)}
                  onChange={(e) => onScopes(e.target.checked ? [...scopes, scope] : scopes.filter((s) => s !== scope))}
                  className="shrink-0 cursor-pointer accent-[var(--orchestr-ai)]"
                />
                <span>{scopeLabel(scope)}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <div className="flex flex-wrap items-center justify-end gap-2 mt-4">
          {why && (
            <span className="text-[11px] mr-auto" style={{ color: "var(--orchestr-ink-subtle)" }}>
              {why}
            </span>
          )}
          <Button type="button" variant="ghost" size="sm" disabled={creating} focusableWhenDisabled onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" variant={commit.variant} size="sm" disabled={Boolean(why)} pending={creating}>
            {creating ? "Creating…" : "Create key"}
          </Button>
        </div>
      </SettingsCard>
    </form>
  );
}

function KeyList({ keys, onRevoke }: { keys: ApiKeySummary[]; onRevoke: (key: ApiKeySummary) => void }) {
  if (keys.length === 0) {
    return (
      <SettingsCard>
        <p className="text-xs m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
          No API keys yet. Create one to call Sarati from CI or a script.
        </p>
      </SettingsCard>
    );
  }
  return (
    <SettingsList as="ul">
      {keys.map((k) => (
        <li key={k.id} className={ROW_PADDING}>
          <SettingsRowHeader
            icon={<Key size={16} />}
            label={k.name}
            detail={
              <>
                <span className="block font-mono text-[11px]">
                  {k.prefix}… · created {formatDate(k.created_at)} ·{" "}
                  {k.last_used_at ? `last used ${formatDate(k.last_used_at)}` : "never used"}
                </span>
                {k.scopes === null ? (
                  <span className="block text-[11px] mt-0.5" style={{ color: "var(--orchestr-warning)" }}>
                    Full access — issued before keys carried scopes. Replace it with a scoped key.
                  </span>
                ) : (
                  <span className="block text-[11px] mt-0.5">{k.scopes.map(scopeLabel).join(" · ")}</span>
                )}
              </>
            }
          >
            <Button variant="ghost" size="sm" aria-label={`Revoke ${k.name}`} onClick={() => onRevoke(k)}>
              Revoke
            </Button>
          </SettingsRowHeader>
        </li>
      ))}
    </SettingsList>
  );
}

/** Keys → API keys: your own `ork_` keys for CI and scripts — create one (shown once), list them, revoke one. */
export default function ApiKeysSettings() {
  const [keys, setKeys] = useState<ApiKeySummary[] | null>(null);
  const [grantable, setGrantable] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);
  const [issued, setIssued] = useState<IssuedApiKey | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<ApiKeySummary | null>(null);
  const [reverifying, setReverifying] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const refocusOpener = useRef(false);
  const primary = usePagePrimary();

  const load = useCallback(async () => {
    try {
      const res = await api.listApiKeys();
      setKeys(res.api_keys.filter((k) => !k.revoked_at));
      setGrantable(res.grantable_scopes);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load your API keys");
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the mount fetch; state is set after its await
    void load();
  }, [load]);

  useEffect(() => {
    if (formOpen || !refocusOpener.current) return;
    refocusOpener.current = false;
    opener.current?.focus();
  }, [formOpen]);

  const closeForm = () => {
    refocusOpener.current = true;
    setFormOpen(false);
    setName("");
    setScopes([]);
  };

  const create = async () => {
    const trimmed = name.trim();
    if (!trimmed || scopes.length === 0 || creating) return;
    setCreating(true);
    try {
      setIssued(await api.createApiKey(trimmed, scopes));
      setFormOpen(false);
      setName("");
      setScopes([]);
      await load();
    } catch (e) {
      if (e instanceof api.ApiError && e.code === "reauth_required") setReverifying(true);
      else toast.error("Couldn't create key", e instanceof Error ? e.message : undefined);
    } finally {
      setCreating(false);
    }
  };

  const revoke = async (k: ApiKeySummary) => {
    try {
      await api.revokeApiKey(k.id);
      toast.success(`Revoked "${k.name}"`);
      await load();
    } catch (e) {
      toast.error("Couldn't revoke key", e instanceof Error ? e.message : undefined);
    }
  };

  return (
    <SettingsSection
      id="api-keys"
      title="API keys"
      description={
        <>
          Let CI and scripts call the Sarati API as you. Send a key as a <code className="text-[11px]">Bearer</code>{" "}token;
          it&apos;s shown once, when you create it.
        </>
      }
      action={
        !formOpen && (
          <Button ref={opener} variant={primary} size="sm" onClick={() => setFormOpen(true)}>
            <Plus size={13} />
            Create key
          </Button>
        )
      }
    >
      {issued && <IssuedKey issued={issued} onDone={() => setIssued(null)} />}
      {formOpen && (
        <CreateForm
          grantable={grantable}
          creating={creating}
          name={name}
          scopes={scopes}
          onName={setName}
          onScopes={setScopes}
          onCreate={() => void create()}
          onCancel={closeForm}
        />
      )}
      <RetryRegion error={error} onRetry={load}>
        {keys === null ? <SettingsSkeleton label="Loading your API keys" /> : <KeyList keys={keys} onRevoke={setConfirmRevoke} />}
      </RetryRegion>

      <ConfirmDialog
        open={confirmRevoke !== null}
        title="Revoke API key?"
        message={`"${confirmRevoke?.name ?? ""}" will stop working immediately — any CI or scripts using it will start failing.`}
        confirmLabel="Revoke"
        destructive
        onConfirm={() => {
          if (confirmRevoke) void revoke(confirmRevoke);
          setConfirmRevoke(null);
        }}
        onCancel={() => setConfirmRevoke(null)}
      />

      <ReverifyDialog
        open={reverifying}
        why="A new API key acts as you until it is revoked, so creating one needs you to confirm it's you."
        returnTo={SETTINGS_PAGE.keys}
        onConfirmed={() => {
          setReverifying(false);
          void create();
        }}
        onCancel={() => setReverifying(false)}
      />
    </SettingsSection>
  );
}
