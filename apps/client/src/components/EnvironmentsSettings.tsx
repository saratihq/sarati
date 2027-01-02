"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Layers, Pencil, Plus, Trash2, X } from "lucide-react";
import * as api from "@/api/client";
import type { Connection } from "@/api/client";
import * as envApi from "@/api/environments";
import type { Environment, EnvironmentSlot } from "@/api/environments";
import type { Variable } from "@/api/variables";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import ConnectAppButton from "@/components/ConnectAppButton";
import { accountInWords, appDisplayName, connectionDetails, connectionHealth, connectionInSlot, connectionName } from "@/lib/connections";
import { toast } from "@/lib/toast";
import { useLandOn } from "@/lib/useLandOn";
import { useVariableList } from "@/lib/useVariableList";
import { useNodeIcons } from "@/store/useNodeIcons";
import NodeIcon from "./NodeIcon";
import ReplaceKeyDialog from "./ReplaceKeyDialog";
import { SaratiLoader } from "./SaratiLogo";
import VariablesSettings from "./VariablesSettings";
import { RetryRegion } from "./ui/retry-region";
import { actsAsOwner, useOrgs } from "@/store/useOrgs";
import { isProtectedEnv } from "@/lib/envPresentation";

// The environments surface: one row per environment, one slot per app. Slots are
// references — assigning never moves the connection, and connecting an account never auto-assigns it.

const cardStyle: React.CSSProperties = {
  background: "var(--orchestr-surface-card)",
  border: "1px solid var(--orchestr-line)",
};

const inputStyle: React.CSSProperties = {
  background: "var(--orchestr-accent-tint)",
  border: "1px solid var(--orchestr-line)",
  color: "var(--orchestr-ink)",
};

interface PendingAssign {
  env: Environment;
  app: string;
  connection: Connection;
  /** The slot's current holder when occupied — replacing it affects env runs. */
  replacing: EnvironmentSlot | null;
  /** Other environments this same account already serves (derived client-side). */
  alsoIn: string[];
}

/** The workspace's environments with their accounts, and its variables under them; `lands` scrolls to the one of the two the address names. */
export default function EnvironmentsSettings({ lands = true }: { lands?: boolean }) {
  // Members see the curation read-only, and so does anyone until the list says their role; this page has no other part that asks for it.
  const mayManage = useOrgs(actsAsOwner);
  const canManage = mayManage === true;
  const list = useVariableList();
  useEffect(() => void useOrgs.getState().fetchOrgs(), []);
  const [environments, setEnvironments] = useState<Environment[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pool, setPool] = useState<Connection[]>([]);
  const [picker, setPicker] = useState<{ envId: string; app: string } | null>(null);
  const [pendingAssign, setPendingAssign] = useState<PendingAssign | null>(null);
  const [replacingKey, setReplacingKey] = useState<EnvironmentSlot | null>(null);
  const [confirmEmpty, setConfirmEmpty] = useState<{ env: Environment; slot: EnvironmentSlot } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Environment | null>(null);
  const [pendingRename, setPendingRename] = useState<{
    env: Environment;
    name: string;
    changes: envApi.UrlChange[];
    /** The list changed after the user had confirmed an earlier one. */
    again: boolean;
  } | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const renameButtons = useRef(new Map<string, HTMLButtonElement>());
  const renamingId = pendingRename?.env.id;
  // The inline editor that opened the confirmation is gone by the time it closes.
  const focusRenameButton = useCallback(
    () => (renamingId ? renameButtons.current.get(renamingId) : undefined),
    [renamingId],
  );
  const [creating, setCreating] = useState(false);

  const load = useCallback(
    () =>
      Promise.all([envApi.listEnvironments(), api.listConnections()])
        .then(([{ environments: envs }, { connections }]) => {
          setEnvironments(envs);
          setPool(connections);
          setLoadError(null);
          const apps = new Set(connections.map((c) => c.provider));
          for (const e of envs) for (const s of e.slots) apps.add(s.app);
          useNodeIcons.getState().fetchIcons([...apps].map((a) => `${a}.connection`));
        })
        .catch((e: unknown) => setLoadError(e instanceof Error ? e.message : "Couldn't load environments")),
    [],
  );

  useEffect(() => {
    void load();
  }, [load]);
  useLandOn("environments", lands && environments !== null);

  // Pool apps plus apps already assigned somewhere, so an assignment owned by another member renders.
  const slotApps = useMemo(() => {
    const apps = new Set(pool.map((c) => c.provider));
    for (const e of environments ?? []) for (const s of e.slots) apps.add(s.app);
    return [...apps].sort((a, b) => a.localeCompare(b));
  }, [pool, environments]);

  // The API reports also_in_environments only AFTER assignment, so sharing is derived from memory.
  const requestAssign = (env: Environment, app: string, connection: Connection) => {
    setPicker(null);
    const replacing = env.slots.find((s) => s.app === app) ?? null;
    if (replacing?.connection_id === connection.id) {
      toast.info("Already assigned", `${sentence(accountInWords(connection, pool))} already handles ${appDisplayName(app)} in ${env.name}.`);
      return;
    }
    const alsoIn = (environments ?? [])
      .filter((e) => e.id !== env.id && e.slots.some((s) => s.connection_id === connection.id))
      .map((e) => e.name);
    setPendingAssign({ env, app, connection, replacing, alsoIn });
  };

  // A newly connected account lands in the pool; the explicit assign confirm still has to run.
  const assignFreshConnection = async (env: Environment, app: string, connectionId: string) => {
    let fresh: Connection | undefined;
    try {
      const { connections } = await api.listConnections();
      setPool(connections);
      fresh = connections.find((c) => c.id === connectionId);
    } catch {
      /* fall through to the minimal shape — the id is what assignment needs */
    }
    requestAssign(env, app, fresh ?? { id: connectionId, provider: app, display_name: null, auth_type: "managed" });
  };

  const doAssign = async ({ env, app, connection }: PendingAssign) => {
    try {
      await envApi.assignSlot(env.id, app, connection.id);
      toast.success(`Assigned to ${env.name}`, `${sentence(accountInWords(connection, pool))} now handles ${appDisplayName(app)} there.`);
      await load();
    } catch (e) {
      toast.error("Couldn't assign", e instanceof Error ? e.message : undefined);
    }
  };

  const doEmpty = async ({ env, slot }: { env: Environment; slot: EnvironmentSlot }) => {
    try {
      await envApi.emptySlot(env.id, slot.app);
      toast.success(`Removed the ${appDisplayName(slot.app)} account from ${env.name}`);
      await load();
    } catch (e) {
      toast.error(`Couldn't remove the ${appDisplayName(slot.app)} account from ${env.name}`, e instanceof Error ? e.message : undefined);
    }
  };

  const doDelete = async (env: Environment) => {
    setDeletingId(env.id);
    try {
      const { removed_pointers, unbound_triggers } = await envApi.deleteEnvironment(env.id);
      toast.success(`Deleted ${env.name}`, `Removed ${removed_pointers} pointers, unbound ${unbound_triggers} triggers.`);
    } catch (e) {
      toast.error(`Couldn't delete ${env.name}`, e instanceof Error ? e.message : undefined);
    } finally {
      // A refused delete may still have unpromoted the env's workflows.
      await load();
      setDeletingId(null);
    }
  };

  const create = async (name: string) => {
    try {
      await envApi.createEnvironment(name);
      toast.success(`Created ${name}`);
      await load();
    } catch (e) {
      toast.error("Couldn't create the environment", e instanceof Error ? e.message : undefined);
    }
  };

  const rename = async (env: Environment, name: string, confirmed?: envApi.UrlChange[]) => {
    try {
      await envApi.renameEnvironment(env.id, name, confirmed);
      setEnvironments((prev) => (prev ?? []).map((e) => (e.id === env.id ? { ...e, name } : e)));
      toast.success(`Renamed to "${name}"`);
    } catch (e) {
      if (e instanceof envApi.RenameMovesUrlsError) {
        setPendingRename({ env, name, changes: e.changes, again: confirmed !== undefined });
        return;
      }
      toast.error("Couldn't rename the environment", e instanceof Error ? e.message : undefined);
    }
  };

  return (
    <>
    <section id="environments" className="mb-10 scroll-mt-7" data-testid="environments-section">
      <h2 className="text-xs text-[var(--orchestr-ink-muted)] font-semibold uppercase tracking-wider mb-1.5 flex items-center gap-1.5">
        <Layers size={13} /> Environments
      </h2>
      <p className="text-[11px] m-0 mb-4" style={{ color: "var(--orchestr-ink-subtle)" }}>
        One account per app per environment — runs promoted to an environment use its accounts. Everything else
        runs on Default, your own connections. An account you assign stays in Default as well.
      </p>

      <RetryRegion error={loadError} onRetry={load}>
        {environments === null ? (
          <div className="flex items-center justify-center py-8">
            <SaratiLoader size={28} />
          </div>
        ) : (
          <div className="space-y-3">
            {environments.map((env) => (
              <EnvironmentRow
                key={env.id}
                env={env}
                canManage={canManage}
                slotApps={slotApps}
                pool={pool}
                picker={picker?.envId === env.id ? picker.app : null}
                onOpenPicker={(app) =>
                  setPicker(picker?.envId === env.id && picker.app === app ? null : { envId: env.id, app })
                }
                onClosePicker={() => setPicker(null)}
                onPick={(app, connection) => requestAssign(env, app, connection)}
                onConnectedNew={(app, connectionId) => void assignFreshConnection(env, app, connectionId)}
                onReplaceKey={(slot) => setReplacingKey(slot)}
                onEmpty={(slot) => setConfirmEmpty({ env, slot })}
                onRename={(name) => void rename(env, name)}
                renameButtonRef={(el) => {
                  if (el) renameButtons.current.set(env.id, el);
                  else renameButtons.current.delete(env.id);
                }}
                deleting={deletingId === env.id}
                onDelete={() => setConfirmDelete(env)}
              />
            ))}

            {canManage && <NewEnvironment
              open={creating}
              onOpen={() => setCreating(true)}
              onCancel={() => setCreating(false)}
              onCreate={(name) => {
                setCreating(false);
                void create(name);
              }}
            />}
          </div>
        )}
      </RetryRegion>

      {replacingKey && (
        <ReplaceKeyDialog
          connectionId={replacingKey.connection_id}
          appName={appDisplayName(replacingKey.app)}
          onClose={() => {
            setReplacingKey(null);
            void load();
          }}
        />
      )}

      {/* Assign: carries the occupied-slot replacement and shared-account warnings. */}
      <ConfirmDialog
        open={pendingAssign !== null}
        title={pendingAssign ? `Assign to ${pendingAssign.env.name}?` : ""}
        message={pendingAssign ? assignMessage(pendingAssign, pool) : ""}
        consequence={
          pendingAssign?.replacing
            ? `Replacing ${accountInWords(connectionInSlot(pendingAssign.replacing, pool), pool)} — ${pendingAssign.env.name} runs will be affected.`
            : undefined
        }
        confirmLabel="Assign"
        destructive={Boolean(pendingAssign?.replacing)}
        onConfirm={() => {
          if (pendingAssign) void doAssign(pendingAssign);
          setPendingAssign(null);
        }}
        onCancel={() => setPendingAssign(null)}
      />

      <ConfirmDialog
        open={confirmEmpty !== null}
        title={confirmEmpty ? `Remove the ${appDisplayName(confirmEmpty.slot.app)} account from ${confirmEmpty.env.name}?` : ""}
        message={
          confirmEmpty
            ? `${confirmEmpty.env.name} runs will fail on ${appDisplayName(confirmEmpty.slot.app)} until ` +
              `reassigned. The account itself stays in Default.`
            : ""
        }
        confirmLabel="Remove account"
        destructive
        onConfirm={() => {
          if (confirmEmpty) void doEmpty(confirmEmpty);
          setConfirmEmpty(null);
        }}
        onCancel={() => setConfirmEmpty(null)}
      />

      <ConfirmDialog
        open={confirmDelete !== null}
        title={confirmDelete ? `Delete ${confirmDelete.name}?` : ""}
        message={
          confirmDelete
            ? whatDeletingStops(confirmDelete) + valuesThatGo(confirmDelete, list.variables)
            : ""
        }
        confirmLabel="Delete environment"
        destructive
        onConfirm={() => {
          if (confirmDelete) void doDelete(confirmDelete);
          setConfirmDelete(null);
        }}
        onCancel={() => setConfirmDelete(null)}
      />

      <ConfirmDialog
        open={pendingRename !== null}
        title={pendingRename ? `Rename ${pendingRename.env.name} to ${pendingRename.name}?` : ""}
        message={
          (pendingRename?.again ? "More trigger URLs change than the ones you confirmed. " : "These trigger URLs change. ") +
          "Anything still sending to an old URL gets a 404 until you give it the new one."
        }
        confirmLabel="Rename"
        returnFocusTo={focusRenameButton}
        onConfirm={() => {
          if (pendingRename) void rename(pendingRename.env, pendingRename.name, pendingRename.changes);
          setPendingRename(null);
        }}
        onCancel={() => setPendingRename(null)}
      >
        {pendingRename && <UrlChangeList changes={pendingRename.changes} />}
      </ConfirmDialog>
    </section>
    {environments && <VariablesSettings list={list} environments={environments} canManage={mayManage} lands={lands} onStale={() => void load()} />}
    </>
  );
}

function UrlChangeList({ changes }: { changes: envApi.UrlChange[] }) {
  return (
    <ul
      className="list-none m-0 mt-3 p-0 max-h-[220px] overflow-y-auto space-y-2"
      aria-label="Trigger URLs that change"
      tabIndex={0}
    >
      {changes.map((c) => (
        <li key={`${c.workflow_id}:${c.trigger}`} className="text-xs">
          <span style={{ color: "var(--orchestr-ink)" }}>{c.workflow_name}</span>
          {" "}
          <span style={{ color: "var(--orchestr-ink-subtle)" }}>
            · {c.trigger === "chat" ? "Chat" : "Incoming webhook"}
          </span>
          <code className="block break-all text-[11px] mt-0.5 line-through" style={{ color: "var(--orchestr-ink-subtle)" }}>
            <span className="sr-only">Old URL: </span>
            {api.absoluteApiUrl(c.from)}
          </code>
          <code className="block break-all text-[11px]" style={{ color: "var(--orchestr-ink-muted)" }}>
            <span className="sr-only">New URL: </span>
            {api.absoluteApiUrl(c.to)}
          </code>
        </li>
      ))}
    </ul>
  );
}

function whatDeletingStops({ name, pointer_count: workflows, trigger_count: triggers }: Environment): string {
  const [workflow, trigger] = [workflows === 1 ? "workflow stops" : "workflows stop", triggers === 1 ? "trigger" : "triggers"];
  if (workflows === 0) return triggers === 0 ? `No workflow runs in ${name}.` : `${triggers} ${trigger} in ${name} will stop.`;
  return `${workflows} ${workflow} running in ${name}${triggers > 0 ? `, with ${triggers} ${trigger}` : ""}.`;
}

function valuesThatGo({ id }: Environment, variables: Variable[] | null): string {
  if (variables === null) return " Its variable values go too.";
  const count = variables.filter(({ values }) => values[id] !== undefined).length;
  if (count === 0) return "";
  return ` Its ${count} variable ${count === 1 ? "value goes" : "values go"} too.`;
}

const sentence = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);

function assignMessage({ env, app, connection, alsoIn }: PendingAssign, pool: Connection[]): string {
  const parts = [`${sentence(accountInWords(connection, pool))} will handle ${appDisplayName(app)} in ${env.name}.`];
  const { trouble, reason } = connectionHealth(connection);
  const why = reason?.split(" — ")[0]!.replace(/\.$/, "");
  if (trouble) parts.push(`${why}, so ${env.name}'s ${appDisplayName(app)} steps will fail until it works again.`);
  if (alsoIn.length > 0) {
    const list = alsoIn.join(", ");
    parts.push(`This account is also ${list}'s — ${list} tests/runs share its data. Assign anyway?`);
  }
  return parts.join(" ");
}

/** An account as a slot and its picker show it: what tells it from the app's others, and its health in the dot and in words. */
function AccountShown({
  connection,
  pool,
  unnamed,
  owner,
  wayOut,
}: {
  connection: Connection;
  pool: Connection[];
  /** What stands for its name when it has none. */
  unnamed?: string;
  owner?: string | null;
  /** What puts its trouble right, under why it is in it. */
  wayOut?: ReactNode;
}) {
  const { trouble, dot, says } = connectionHealth(connection);
  const name = connectionName(connection) ?? unnamed;
  const details = connectionDetails(connection, pool);
  if (owner) details.push(connection.created_at ? `${details.pop()} by ${owner}` : owner);
  return (
    <>
      <span
        aria-hidden
        title={says}
        className="w-1.5 h-1.5 rounded-full shrink-0"
        style={{ background: dot }}
      />
      <span className="min-w-0 wrap-anywhere text-[11px] max-sm:order-last max-sm:basis-full" style={{ color: "var(--orchestr-ink-muted)" }}>
        {name && <span style={{ color: "var(--orchestr-ink)" }}>{name}</span>}
        {name && details.length > 0 && " · "}
        {details.join(" · ")}
        {(trouble || connection.status_reason) && (
          <span className="block text-[10px]">
            {trouble && (
              <span className="font-medium" style={{ color: trouble.color }}>
                {trouble.label}
              </span>
            )}
            {trouble && connection.status_reason && " · "}
            {connection.status_reason}
          </span>
        )}
        {wayOut && <span className="block text-[11px]">{wayOut}</span>}
      </span>
    </>
  );
}

// One environment row: name, counts, delete (never prod), and the per-app slot list.
function EnvironmentRow({
  env,
  canManage,
  slotApps,
  pool,
  picker,
  onOpenPicker,
  onClosePicker,
  onPick,
  onConnectedNew,
  onReplaceKey,
  onEmpty,
  onRename,
  renameButtonRef,
  deleting,
  onDelete,
}: {
  env: Environment;
  /** Owner/admin (or personal workspace). Members get the read-only view. */
  canManage: boolean;
  slotApps: string[];
  pool: Connection[];
  /** The app whose assign picker is open in THIS row, if any. */
  picker: string | null;
  onOpenPicker: (app: string) => void;
  onClosePicker: () => void;
  onPick: (app: string, connection: Connection) => void;
  onConnectedNew: (app: string, connectionId: string) => void;
  onReplaceKey: (slot: EnvironmentSlot) => void;
  onEmpty: (slot: EnvironmentSlot) => void;
  onRename: (name: string) => void;
  renameButtonRef: (el: HTMLButtonElement | null) => void;
  /** A delete of this env is in flight. */
  deleting: boolean;
  onDelete: () => void;
}) {
  const isMember = useOrgs(actsAsOwner) === false;
  const locked = isProtectedEnv(env);
  // Only assigned slots render; new ones enter through "+ Assign an app".
  const visibleApps = slotApps.filter((app) => env.slots.some((s) => s.app === app) || picker === app);
  const unassignedApps = slotApps.filter((app) => !env.slots.some((s) => s.app === app));
  const [chooserOpen, setChooserOpen] = useState(false);
  const [chooserQuery, setChooserQuery] = useState("");
  return (
    <div className="rounded-xl p-4" style={cardStyle} data-testid={`env-row-${env.name}`}>
      <div className="flex items-center gap-2 mb-2.5">
        <EnvName
          name={env.name}
          canRename={!locked && canManage && !deleting}
          onRename={onRename}
          buttonRef={renameButtonRef}
        />
        <span className="text-[11px] shrink-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
          {deleting ? "Deleting — removing its triggers from their apps…" : countsLabel(env)}
        </span>
        {!locked && canManage && (
          <Button
            variant="ghost"
            size="icon-xs"
            className="ml-auto"
            aria-label={`Delete ${env.name}`}
            pending={deleting}
            onClick={onDelete}
          >
            <Trash2 size={12} />
          </Button>
        )}
      </div>

      {visibleApps.length === 0 && (
        <p className="text-[11px] m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
          {isMember
            ? "No accounts assigned yet — an owner or admin assigns them."
            : canManage && slotApps.length === 0
              ? "Nothing to assign yet — connect an app under Default first."
              : "No accounts assigned yet."}
        </p>
      )}
      {visibleApps.length > 0 && (
        <div className="space-y-1.5">
          {visibleApps.map((app) => {
            const slot = env.slots.find((s) => s.app === app) ?? null;
            return (
              <div key={app}>
                <SlotRow
                  env={env}
                  app={app}
                  slot={slot}
                  pool={pool}
                  readOnly={!canManage}
                  pickerOpen={picker === app}
                  onOpenPicker={() => onOpenPicker(app)}
                  onReplaceKey={() => slot && onReplaceKey(slot)}
                  onEmpty={() => slot && onEmpty(slot)}
                />
                {canManage && picker === app && (
                  <AssignPicker
                    env={env}
                    app={app}
                    refused={wantsNewKey(slot) ? slot.connection_id : undefined}
                    pool={pool}
                    onPick={(c) => onPick(app, c)}
                    onConnectedNew={(id) => onConnectedNew(app, id)}
                    onClose={onClosePicker}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}
      {canManage && unassignedApps.length > 0 && (
        <div className="mt-2">
          {!chooserOpen ? (
            <Button variant="ghost" size="xs" onClick={() => setChooserOpen(true)}>
              <Plus size={12} /> Assign an app
            </Button>
          ) : (
            <div
              role="group"
              aria-label={`Pick an app to assign in ${env.name}`}
              className="rounded-lg p-2"
              style={{ background: "var(--orchestr-surface)", border: "1px solid var(--orchestr-line)" }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setChooserOpen(false);
                  setChooserQuery("");
                }
              }}
            >
              <div className="flex items-center gap-2 mb-1.5">
                <input
                  autoFocus
                  value={chooserQuery}
                  onChange={(e) => setChooserQuery(e.target.value)}
                  placeholder="Search apps…"
                  aria-label="Search apps to assign"
                  className="flex-1 min-w-0 h-7 px-2 rounded text-[12px] outline-none"
                  style={{
                    background: "var(--orchestr-field)",
                    border: "1px solid var(--orchestr-line)",
                    color: "var(--orchestr-ink)",
                  }}
                />
                <button
                  type="button"
                  onClick={() => {
                    setChooserOpen(false);
                    setChooserQuery("");
                  }}
                  aria-label="Close app picker"
                  className="bg-transparent border-none cursor-pointer p-0"
                  style={{ color: "var(--orchestr-ink-subtle)" }}
                >
                  <X size={13} />
                </button>
              </div>
              <div className="max-h-44 overflow-y-auto space-y-0.5">
                {unassignedApps
                  .filter((app) => appDisplayName(app).toLowerCase().includes(chooserQuery.toLowerCase()))
                  .map((app) => (
                    <button
                      key={app}
                      type="button"
                      onClick={() => {
                        setChooserOpen(false);
                        setChooserQuery("");
                        onOpenPicker(app);
                      }}
                      className="w-full flex items-center gap-2 text-left text-[12px] py-1.5 px-2 rounded cursor-pointer border-none bg-transparent hover:bg-[var(--orchestr-accent-tint)]"
                      style={{ color: "var(--orchestr-ink)" }}
                    >
                      <NodeIcon nodeType={`${app}.connection`} size={13} />
                      {appDisplayName(app)}
                    </button>
                  ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function countsLabel(env: Environment): string {
  if (env.pointer_count === 0 && env.trigger_count === 0) return "not in use yet";
  const parts: string[] = [];
  if (env.pointer_count > 0) parts.push(`${env.pointer_count} workflow${env.pointer_count === 1 ? "" : "s"}`);
  if (env.trigger_count > 0) parts.push(`${env.trigger_count} trigger${env.trigger_count === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

// Inline env rename; the host owns the PATCH and state sync. Prod never renders a pencil.
function EnvName({
  name,
  canRename,
  onRename,
  buttonRef,
}: {
  name: string;
  canRename: boolean;
  onRename: (name: string) => void;
  buttonRef: (el: HTMLButtonElement | null) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(name);

  // The row shows the saved name, so a rename that is refused or waits on a confirmation never looks applied.
  const commit = () => {
    const next = value.trim();
    setEditing(false);
    if (next && next !== name) onRename(next);
  };

  if (editing) {
    return (
      <input
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
          if (e.key === "Escape") setEditing(false);
        }}
        autoFocus
        aria-label="Environment name"
        className="bg-transparent border-none outline-none min-w-0 w-[160px] text-[13px] font-semibold"
        style={{ color: "var(--orchestr-ink)", borderBottom: "1px solid var(--orchestr-line-strong)" }}
      />
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 min-w-0">
      <span className="text-[13px] font-semibold truncate" style={{ color: "var(--orchestr-ink)" }}>
        {name}
      </span>
      {canRename && (
        <button
          ref={buttonRef}
          type="button"
          aria-label={`Rename ${name}`}
          onClick={() => {
            setValue(name);
            setEditing(true);
          }}
          className="shrink-0 bg-transparent border-none p-0.5 cursor-pointer inline-flex"
          style={{ color: "var(--orchestr-ink-subtle)" }}
        >
          <Pencil size={11} />
        </button>
      )}
    </span>
  );
}

// One slot: the assigned account with its way out of trouble, another one or none in its place, or an empty slot with Assign.
/** Whether a slot's account works again once its owner pastes a new key. */
function wantsNewKey(slot: EnvironmentSlot | null): slot is EnvironmentSlot {
  return slot?.pasted_key === true && slot.status !== "active";
}

function SlotRow({
  env,
  app,
  slot,
  pool,
  readOnly,
  pickerOpen,
  onOpenPicker,
  onReplaceKey,
  onEmpty,
}: {
  env: Environment;
  app: string;
  slot: EnvironmentSlot | null;
  pool: Connection[];
  /** Member view: the assignment is information, not a control. */
  readOnly: boolean;
  pickerOpen: boolean;
  onOpenPicker: () => void;
  onReplaceKey: () => void;
  onEmpty: () => void;
}) {
  const appName = appDisplayName(app);
  const yours = pool.some((c) => c.id === slot?.connection_id);
  const wayOut = !wantsNewKey(slot) ? null : yours ? (
    <button
      type="button"
      onClick={onReplaceKey}
      aria-label={`Replace key of ${appName} in ${env.name}`}
      className="min-h-6 max-sm:min-h-8 bg-transparent border-none p-0 cursor-pointer font-medium underline underline-offset-2"
      style={{ color: "var(--orchestr-accent)" }}
    >
      Replace key
    </button>
  ) : slot.owner_label ? (
    `Ask ${slot.owner_label} to replace it.`
  ) : null;
  return (
    <div
      className="flex max-sm:flex-wrap items-center gap-x-2 gap-y-1 rounded-lg py-1.5 px-2"
      style={{ background: "var(--orchestr-accent-tint)" }}
      data-testid={`slot-${env.name}-${app}`}
    >
      <NodeIcon nodeType={`${app}.connection`} size={14} />
      <span className="text-[12px] font-medium shrink-0" style={{ color: "var(--orchestr-ink)" }}>
        {appName}
      </span>
      {slot ? (
        <>
          <AccountShown connection={connectionInSlot(slot, pool)} pool={pool} owner={slot.owner_label} wayOut={wayOut} />
          {!readOnly && (
          <span className="ml-auto inline-flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              onClick={onOpenPicker}
              aria-label={`Use another ${appName} account in ${env.name}`}
              aria-expanded={pickerOpen}
              className="text-[10.5px] font-medium bg-transparent border-none cursor-pointer px-1 rounded text-[var(--orchestr-ink-subtle)] hover:text-[var(--orchestr-ink)] transition-colors"
            >
              Use another account
            </button>
            <button
              type="button"
              onClick={onEmpty}
              aria-label={`Remove the ${appName} account from ${env.name}`}
              className="bg-transparent border-none cursor-pointer p-0.5 rounded opacity-50 hover:opacity-100 transition-opacity"
              style={{ color: "var(--orchestr-ink-muted)" }}
            >
              <X size={12} />
            </button>
          </span>
          )}
        </>
      ) : (
        <>
          <span className="text-[11px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
            no account assigned
          </span>
          {!readOnly && (
            <Button
              variant="ghost"
              size="xs"
              className="ml-auto"
              aria-label={`Assign ${appName} in ${env.name}`}
              aria-expanded={pickerOpen}
              onClick={onOpenPicker}
            >
              Assign
            </Button>
          )}
        </>
      )}
    </div>
  );
}

// The assign picker for one (env, app) slot: pool accounts for that app, plus a Connect-new path.
function AssignPicker({
  env,
  app,
  refused,
  pool,
  onPick,
  onConnectedNew,
  onClose,
}: {
  env: Environment;
  app: string;
  /** The connection in the slot whose key was refused: it is replaced there, never picked again. */
  refused?: string;
  pool: Connection[];
  onPick: (connection: Connection) => void;
  onConnectedNew: (connectionId: string) => void;
  onClose: () => void;
}) {
  const appName = appDisplayName(app);
  // Which accounts serve this app is the service's rule (a `zoho` account serves `zoho-crm`), never a local copy.
  const [options, setOptions] = useState<Connection[] | null>(null);
  const [optionsError, setOptionsError] = useState<string | null>(null);
  const asked = useRef(0);
  const load = useCallback(async () => {
    const ask = ++asked.current;
    try {
      const { connections } = await api.listConnections(app);
      if (ask !== asked.current) return;
      setOptions(connections.filter((c) => c.id !== refused));
      setOptionsError(null);
    } catch (e) {
      if (ask === asked.current) setOptionsError(e instanceof Error ? e.message : `Couldn't load your ${appName} accounts`);
    }
  }, [app, appName, refused]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load() sets state only once it answers
    void load();
  }, [load, pool]);
  return (
    <div
      role="group"
      aria-label={`Assign ${appName} in ${env.name}`}
      className="mt-1 mb-1.5 rounded-lg p-2"
      style={{ background: "var(--orchestr-surface)", border: "1px solid var(--orchestr-line)" }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && e.currentTarget.contains(e.target as Node)) onClose();
      }}
    >
      <div className="flex items-center justify-between gap-2 mb-1.5 px-1">
        <span className="text-[11px] font-medium" style={{ color: "var(--orchestr-ink-muted)" }}>
          Pick an account for {appName} from Default
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close account picker"
          className="bg-transparent border-none cursor-pointer p-0"
          style={{ color: "var(--orchestr-ink-subtle)" }}
        >
          <X size={13} />
        </button>
      </div>
      <RetryRegion error={optionsError} onRetry={load} className={optionsError ? "px-1 pb-1.5" : undefined}>
        {options === null ? (
          <p className="text-[11px] m-0 px-1 pb-1.5" style={{ color: "var(--orchestr-ink-subtle)" }}>
            Loading your {appName} accounts…
          </p>
        ) : options.length === 0 ? (
          <p className="text-[11px] m-0 px-1 pb-1.5" style={{ color: "var(--orchestr-ink-subtle)" }}>
            {refused ? `No other ${appName} account in Default yet.` : `No ${appName} accounts in Default yet.`}
          </p>
        ) : (
          <div className="space-y-0.5 mb-1.5">
            {options.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => onPick(c)}
                className="w-full flex items-center gap-2 text-left py-1.5 px-2 rounded cursor-pointer border-none bg-transparent hover:bg-[var(--orchestr-accent-tint)]"
              >
                <AccountShown connection={c} pool={options} unnamed={appDisplayName(c.provider)} />
              </button>
            ))}
          </div>
        )}
      </RetryRegion>
      <ConnectAppButton variant="ghost" size="xs" app={app} appName={appName} onConnected={onConnectedNew}>
        <Plus size={12} /> Connect a new {appName} account
      </ConnectAppButton>
    </div>
  );
}

// "New environment": a button that becomes an inline name input (Enter creates, Escape cancels).
function NewEnvironment({
  open,
  onOpen,
  onCancel,
  onCreate,
}: {
  open: boolean;
  onOpen: () => void;
  onCancel: () => void;
  onCreate: (name: string) => void;
}) {
  const [name, setName] = useState("");
  if (!open) {
    return (
      <Button variant="ghost" size="sm" onClick={onOpen} data-testid="env-new">
        <Plus size={12} /> New environment
      </Button>
    );
  }
  const commit = () => {
    const next = name.trim();
    if (!next) {
      onCancel();
      return;
    }
    setName("");
    onCreate(next);
  };
  return (
    <div className="rounded-xl p-3 flex items-center gap-2" style={cardStyle}>
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
          if (e.key === "Escape") {
            setName("");
            onCancel();
          }
        }}
        autoFocus
        placeholder="Environment name — e.g. qa"
        aria-label="New environment name"
        className="flex-1 py-1.5 px-2 rounded-lg text-[12px] outline-none"
        style={inputStyle}
      />
      <Button variant="secondary" size="sm" onClick={commit} disabled={!name.trim()}>
        Create
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Cancel new environment"
        onClick={() => {
          setName("");
          onCancel();
        }}
      >
        <X size={13} />
      </Button>
    </div>
  );
}
