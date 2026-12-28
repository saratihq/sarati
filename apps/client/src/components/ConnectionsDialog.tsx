"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { motion } from "framer-motion";
import { Pencil, Activity, ChevronLeft, KeyRound, RefreshCw, Search, X } from "lucide-react";
import * as api from "@/api/client";
import type { AccountIdentity, Connection, ManagedApp } from "@/api/client";
import * as envApi from "@/api/environments";
import type { ConnectionReference } from "@/api/environments";
import { appMatches, loadByoApps, unlistedApp, type ByoApp } from "@/lib/byoConnect";
import { checkConnection } from "@/lib/checkConnection";
import { accountLabel, appDisplayName, connectionCalled, connectedWhereAlike, connectionHealth, describeAccount } from "@/lib/connections";
import { timeAgo } from "@/lib/format";
import { connectAppWithFeedback } from "@/lib/managedConnect";
import { environmentNames, retireReplaced } from "@/lib/replaceConnection";
import { toast } from "@/lib/toast";
import { useNodeIcons } from "@/store/useNodeIcons";
import ByoConnectForm, { ByoAppGrid } from "./ByoConnectForm";
import NodeIcon from "./NodeIcon";
import ReplaceKeyForm from "./ReplaceKeyForm";
import { SaratiLoader } from "./SaratiLogo";
import { ConfirmDialog } from "./ui/confirm-dialog";
import { RetryRegion } from "./ui/retry-region";

// Curated pre-search set, shown in this order. Slugs must match the managed apps list; misses are skipped.
const POPULAR_SLUGS = [
  "slack",
  "gmail",
  "sheets",
  "docs",
  "drive",
  "calendar",
  "notion",
  "github",
  "airtable",
  "hubspot",
  "linear",
  "jira",
  "asana",
  "discord",
  "zoom",
  "outlook",
  "dropbox",
  "stripe",
  "todoist",
  "clickup",
  "typeform",
  "calendly",
];
const POPULAR_SET = new Set(POPULAR_SLUGS);

// Attention-first band order: broken first, then pending, then the healthy actives.
const STATUS_ORDER: Record<string, number> = { failed: 0, expired: 1, pending: 2, active: 3 };
const NO_PROVIDERS = new Set<string>();

/** The connect-an-app picker: connected band on top, searchable catalog below; never navigates. */
export default function ConnectionsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  if (!open) return null;
  return <ConnectionsDialogBody onClose={onClose} />;
}

function ConnectionsDialogBody({ onClose }: { onClose: () => void }) {
  const [apps, setApps] = useState<ManagedApp[] | null>(null);
  const [appsError, setAppsError] = useState<string | null>(null);
  const [connections, setConnections] = useState<Connection[]>([]);
  // Separates "not fetched yet" from "genuinely empty", so the empty prompt can't flash during load.
  const [connectionsLoaded, setConnectionsLoaded] = useState(false);
  const [q, setQ] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState<Connection | null>(null);
  // Second-stage delete confirm after a 409: name the env slots holding it, then force.
  const [forceRemove, setForceRemove] = useState<{ connection: Connection; references: ConnectionReference[] } | null>(
    null,
  );
  const [reconnectingId, setReconnectingId] = useState<string | null>(null);
  /** The connection whose form is open for a new one in its place, or for a new key of it. */
  const [replacing, setReplacing] = useState<{ connection: Connection; asked: number }>();
  // `managedAvailable` picks the lead surface; `mode` stays null until known so nothing flashes.
  const [managedAvailable, setManagedAvailable] = useState<boolean | null>(null);
  const [mode, setMode] = useState<"managed" | "byo" | null>(null);
  const [byoApps, setByoApps] = useState<ByoApp[] | null>(null);
  const [byoError, setByoError] = useState<string | null>(null);
  /** The app found by the search whose own-credentials form is open. */
  const [found, setFound] = useState<ByoApp>();
  // Null while unknown: a guess could sign someone in through the wrong app.
  const [envProviders, setEnvProviders] = useState<Set<string> | null>(null);
  /** Connections removed here, or found working: what was said of one before no longer holds. */
  const [settled, setSettled] = useState<ReadonlySet<string>>(new Set());
  const settle = (id: string) => {
    toast.settled(id);
    setSettled((before) => new Set(before).add(id));
  };

  // The band shows EVERY connection with its status: pending/failed rows would otherwise be
  // invisible and unrecoverable. The grid's de-dup reads the same list.
  /** Which account each connection answers as, once known — kept for the life of the dialog. */
  const [accounts, setAccounts] = useState<Record<string, AccountIdentity>>({});

  /**
   * Which account each connection answers as. The list carries every answer the provider has given;
   * a connection never asked yet is asked after the list lands, so a chip without one is honest.
   */
  const asked = useRef(new Set<string>());
  /** How often each connection's key was replaced here: an answer about the key before is nobody's. */
  const newKeys = useRef(new Map<string, number>());
  const keyOf = (id: string) => newKeys.current.get(id) ?? 0;
  const learn = useCallback((id: string, key: number, account: AccountIdentity) => {
    if (keyOf(id) === key) setAccounts((prev) => ({ ...prev, [id]: account }));
  }, []);
  const fillAccounts = useCallback((rows: Connection[]) => {
    for (const row of rows) {
      const key = keyOf(row.id);
      const known = row.account;
      if (known) {
        setAccounts((prev) => ({ ...prev, [row.id]: known }));
        continue;
      }
      // Once per state it is in: every try of a key reads the list again, and requests are limited by the minute.
      const question = `${row.id} ${row.status} ${key}`;
      if (asked.current.has(question)) continue;
      asked.current.add(question);
      void api
        .connectionAccount(row.id)
        .then(({ account }) => {
          if (account) learn(row.id, key, account);
        })
        .catch(() => {
          /* identity is additive — a connection that cannot answer just stays unlabelled */
          asked.current.delete(question);
        });
    }
  }, [learn]);

  const lists = useRef({ sent: 0, shown: 0 });
  const refreshConnections = useCallback(() => {
    const sent = ++lists.current.sent;
    api
      .listConnections()
      .then(({ connections: c }) => {
        // An earlier list that comes in later tells of what is over.
        if (sent < lists.current.shown) return;
        lists.current.shown = sent;
        setConnections(c);
        setConnectionsLoaded(true);
        fillAccounts(c);
        useNodeIcons.getState().fetchIcons(c.map((x) => `${x.provider}.connection`));
      })
      .catch(() => {
        /* the connect toast already reported; list catches up next open */
      });
  }, [fillAccounts]);

  // The full catalog is fetched once and filtered client-side; the curation needs the whole list.
  const fetchApps = useCallback(async () => {
    try {
      const { apps: rows } = await api.listManagedApps();
      setApps(rows);
      setAppsError(null);
      useNodeIcons.getState().fetchIcons(rows.map((a) => `${a.slug}.connection`));
    } catch (e) {
      setAppsError(e instanceof Error ? e.message : "Failed to load apps");
    }
  }, []);

  // Capabilities + BYO catalog, all best-effort: a failure just leaves managed-first.
  const fetchByo = useCallback(
    () =>
      Promise.all([
        api
          .getConnectionCapabilities()
          .then(({ managed_available }) => {
            setManagedAvailable(managed_available);
            setMode((m) => m ?? (managed_available ? "managed" : "byo"));
          })
          .catch(() => {
            setManagedAvailable(true); // assume managed on an unknown; safe default
            setMode((m) => m ?? "managed");
          }),
        loadByoApps()
          .then((rows) => {
            setByoApps(rows);
            setByoError(null);
            useNodeIcons.getState().fetchIcons(rows.map((a) => `${a.slug}.connection`));
          })
          .catch((e: unknown) => setByoError(e instanceof Error ? e.message : "Failed to load apps")),
        api
          .listIntegrationProviders()
          .then(({ providers }) => setEnvProviders(new Set(providers.map((p) => p.provider))))
          .catch(() => setEnvProviders(null)),
      ]),
    [],
  );

  useEffect(() => {
    refreshConnections();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetchApps() sets state only once it answers
    void fetchApps();
    void fetchByo();
  }, [refreshConnections, fetchApps, fetchByo]);

  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const modal = document.activeElement?.closest('[aria-modal="true"]');
      // A question opened over this one is answered first.
      if (e.key === "Escape" && (!modal || modal === dialog.current)) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  // One display-name source for the band and the grid: the catalog name, else a slug prettifier.
  const appNameBySlug = useMemo(
    () => new Map((apps ?? []).map((a) => [a.slug, a.name])),
    [apps],
  );
  const appLabel = useCallback(
    (slug: string) => appNameBySlug.get(slug) ?? appDisplayName(slug),
    [appNameBySlug],
  );

  // A plain delete 409s while env slots reference the connection; force only after confirm.
  const remove = async (c: Connection, force = false) => {
    setConnections((prev) => prev.filter((x) => x.id !== c.id));
    try {
      await envApi.deleteConnection(c.id, force);
      settle(c.id);
      toast.success(`Disconnected ${c.display_name || appLabel(c.provider)}`);
    } catch (e) {
      if (e instanceof envApi.ConnectionInUseError) {
        setForceRemove({ connection: c, references: e.references });
      } else {
        toast.error("Couldn't disconnect", e instanceof Error ? e.message : undefined);
      }
      refreshConnections();
    }
  };

  // On-demand health check; the service's `detail` is already plain language, so it toasts verbatim.
  const [testingId, setTestingId] = useState<string | null>(null);
  const testConn = async (c: Connection) => {
    if (testingId) return;
    setTestingId(c.id);
    const key = keyOf(c.id);
    const label = c.display_name || appLabel(c.provider);
    try {
      const { named, ...res } = await checkConnection(c.id, true);
      if (res.ok) {
        settle(c.id);
        toast.success(`${label} is working`, named?.detail ?? res.detail);
        const identity = named?.account;
        if (identity) learn(c.id, key, identity);
      } else if (res.unchecked) {
        toast.about(c.id, "info", `${label} wasn't checked`, res.detail);
      } else if (res.status === "active") {
        toast.about(c.id, "warning", `${label} is still connected`, res.detail);
      } else {
        toast.about(c.id, "error", `${label} needs attention`, res.detail);
      }
      refreshConnections();
    } catch (e) {
      toast.about(c.id, "error", `Couldn't check ${label}`, e instanceof Error ? e.message : undefined);
    } finally {
      setTestingId(null);
    }
  };

  /** One-click made it, or an operator's app that is gone since, which one-click stands in for. */
  const isOneClick = (c: Connection) =>
    c.auth_type === "managed" ||
    (c.auth_type === "oauth2" && !c.oauth_client && envProviders?.has(c.provider) === false && managedAvailable !== false);

  const openFormFor = (connection: Connection) => {
    toast.settled(connection.id);
    setReplacing((before) => ({ connection, asked: (before?.asked ?? 0) + 1 }));
    setMode("byo");
  };

  const keyReplaced = (id: string) => {
    settle(id);
    newKeys.current.set(id, keyOf(id) + 1);
    setAccounts(({ [id]: _before, ...others }) => others);
    refreshConnections();
  };

  // Reconnect goes the way the sign-in was made: the form for an OAuth app, else the hosted flow, then retires the row the fresh account takes the place of.
  const reconnect = async (c: Connection) => {
    if (!isOneClick(c)) return openFormFor(c);
    toast.settled(c.id);
    setReconnectingId(c.id);
    try {
      const newId = await connectAppWithFeedback(c.provider, appLabel(c.provider));
      if (!newId) return;
      const stays = await retireReplaced(c, newId, true);
      if (stays) toast.warning(`The old ${appLabel(c.provider)} connection is still there`, stays);
      refreshConnections();
    } finally {
      // Unless a later one took over.
      setReconnectingId((now) => (now === c.id ? null : now));
    }
  };

  // Runnable apps only: executable !== false hides an app no rail can run.
  const searchable = useMemo(() => (apps ?? []).filter((a) => a.executable !== false), [apps]);
  const connectedCountBySlug = useMemo(() => {
    const m = new Map<string, number>();
    for (const c of connections) m.set(c.provider, (m.get(c.provider) ?? 0) + 1);
    return m;
  }, [connections]);
  // Browsing hides already-connected apps (they're in the band); search still returns them, flagged.
  const available = useMemo(
    () => searchable.filter((a) => !connectedCountBySlug.has(a.slug)),
    [searchable, connectedCountBySlug],
  );

  const named = useMemo(
    () => connections.map((c) => ({ ...c, account: accounts[c.id] ?? c.account })),
    [connections, accounts],
  );
  // As it stands now: a Test may find it working while its form is open.
  const replaced = named.find((c) => c.id === replacing?.connection.id);
  // Kept once it is off the list, so its form can say that it was removed.
  const target = replaced ?? replacing?.connection;
  const newKeyOf = target && isPastedKey(target) ? target : undefined;
  const leaveForm = () => {
    setReplacing(undefined);
    setFound(undefined);
    if (managedAvailable) setMode("managed");
  };

  const needle = q.trim().toLowerCase();
  const results = useMemo(
    () => (needle ? searchable.filter((a) => appMatches(a, needle)) : []),
    [searchable, needle],
  );
  // One that also signs in with one click is offered that way only.
  const ownResults = useMemo(() => {
    const oneClick = new Set(searchable.map((a) => a.slug));
    return needle ? (byoApps ?? []).filter((a) => !oneClick.has(a.slug) && appMatches(a, needle)) : [];
  }, [searchable, byoApps, needle]);
  const popular = useMemo(() => {
    const bySlug = new Map(available.map((a) => [a.slug, a]));
    return POPULAR_SLUGS.map((s) => bySlug.get(s)).filter((a): a is ManagedApp => a !== undefined);
  }, [available]);
  const rest = useMemo(() => available.filter((a) => !POPULAR_SET.has(a.slug)), [available]);
  const bandConnections = useMemo(
    () =>
      [...connections].sort(
        (a, b) => (STATUS_ORDER[a.status ?? "active"] ?? 2) - (STATUS_ORDER[b.status ?? "active"] ?? 2),
      ),
    [connections],
  );

  const withAccount = (c: Connection) => ({ ...c, account: accounts[c.id] ?? c.account });
  const known = connections.map(withAccount);
  const called = (c: Connection) => connectionCalled(withAccount(c), appLabel(c.provider), known);
  const title = newKeyOf ? `Replace ${appLabel(newKeyOf.provider)} key` : "Connect an app";

  return (
    <div
      className="fixed inset-0 z-[300] flex items-center justify-center p-4"
      style={{ background: "rgba(0,0,0,0.6)", backdropFilter: "blur(4px)" }}
      onClick={onClose}
    >
      <motion.div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        initial={{ opacity: 0, scale: 0.97 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: 0.15 }}
        className="rounded-2xl w-full max-w-[560px] max-h-[80vh] flex flex-col overflow-hidden"
        style={{
          background: "var(--orchestr-surface-raised)",
          border: "1px solid var(--orchestr-line-strong)",
          boxShadow: "0 16px 48px rgba(0,0,0,0.6)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center gap-3 px-5 pt-4 pb-3">
          {newKeyOf && (
            <button
              type="button"
              onClick={leaveForm}
              aria-label="Back to your connections"
              className="bg-transparent border-none cursor-pointer p-1 -ml-1 rounded-lg shrink-0"
              style={{ color: "var(--orchestr-ink-subtle)" }}
            >
              <ChevronLeft size={16} />
            </button>
          )}
          <div className="flex-1 min-w-0">
            <h2 className="text-[15px] font-semibold m-0" style={{ color: "var(--orchestr-ink)" }}>
              {title}
            </h2>
            {!newKeyOf && (
              <p className="text-[12px] m-0 mt-0.5" style={{ color: "var(--orchestr-ink-subtle)" }}>
                {mode === "byo"
                  ? "Connect an app with your own credentials."
                  : "Sign in once — Sarati manages the credentials, nothing to configure."}
              </p>
            )}
          </div>
          <button
            onClick={onClose}
            aria-label="Close"
            className="bg-transparent border-none cursor-pointer p-1 rounded-lg shrink-0"
            style={{ color: "var(--orchestr-ink-subtle)" }}
          >
            <X size={16} />
          </button>
        </div>

        {/* Connected band, height-capped so it can't crowd out the grid. */}
        {newKeyOf ? null : connections.length > 0 ? (
          <div className="px-5 pb-3">
            <div className="text-[11px] font-medium mb-2" style={{ color: "var(--orchestr-ink-muted)" }}>
              Connected
            </div>
            <div
              data-testid="connected-band"
              className="flex flex-wrap gap-1.5 overflow-y-auto pr-0.5"
              style={{ maxHeight: 104 }}
            >
              {bandConnections.map((c) => (
                <ConnectionChip
                  key={c.id}
                  connection={c}
                  label={c.display_name || appLabel(c.provider)}
                  account={accounts[c.id]}
                  day={connectedWhereAlike(withAccount(c), known)}
                  called={called(c)}
                  reconnecting={reconnectingId === c.id}
                  testing={testingId === c.id}
                  onTest={() => void testConn(c)}
                  onReconnect={() => (isPastedKey(c) ? openFormFor(c) : void reconnect(c))}
                  onRemove={() => setConfirmRemove(c)}
                  onRename={async (name) => {
                    const trimmed = name.trim();
                    if (trimmed === (c.display_name ?? "")) return;
                    try {
                      await api.renameConnection(c.id, trimmed === "" ? null : trimmed);
                      await refreshConnections();
                    } catch (e) {
                      toast.error("Couldn't rename", e instanceof Error ? e.message : undefined);
                    }
                  }}
                />
              ))}
            </div>
          </div>
        ) : connectionsLoaded ? (
          <div className="px-5 pb-3">
            <p
              data-testid="connections-empty"
              className="text-[12px] m-0"
              style={{ color: "var(--orchestr-ink-subtle)" }}
            >
              No connections yet — connect an app below to use it in your workflows.
            </p>
          </div>
        ) : null}

        {/* Search — managed grid only; the BYO form carries its own search */}
        {mode === "managed" && (
          <div className="px-5 pb-3">
            <div
              className="flex items-center gap-2 h-9 px-3 rounded-lg"
              style={{ background: "var(--orchestr-field)", border: "1px solid var(--orchestr-line)" }}
            >
              <Search size={13} style={{ color: "var(--orchestr-ink-subtle)" }} />
              <input
                autoFocus
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Search apps — Slack, Gmail, Notion…"
                aria-label="Search apps"
                className="flex-1 bg-transparent border-none outline-none text-[12px]"
                style={{ color: "var(--orchestr-ink)" }}
              />
            </div>
          </div>
        )}

        {/* Connect area: the managed grid, the BYO form, or a loader until we know which leads. */}
        <div className="px-5 pb-5 overflow-y-auto flex-1 min-h-0">
          {mode === null ? (
            <div className="flex justify-center py-10">
              <SaratiLoader size={28} />
            </div>
          ) : mode === "byo" ? (
            <RetryRegion error={byoError} onRetry={fetchByo}>
              {byoApps === null ? (
                <div className="flex justify-center py-10">
                  <SaratiLoader size={28} />
                </div>
              ) : newKeyOf ? (
                <ReplaceKeyForm
                  key={replacing?.asked}
                  app={byoApps.find(({ slug }) => slug === newKeyOf.provider) ?? unlistedApp(newKeyOf.provider)}
                  connection={newKeyOf}
                  onReplaced={() => keyReplaced(newKeyOf.id)}
                  onChanged={refreshConnections}
                  onDone={leaveForm}
                />
              ) : (
                <ByoConnectForm
                  key={replacing?.asked}
                  replaces={replaced}
                  first={found}
                  connections={named}
                  settled={settled}
                  apps={byoApps}
                  envProviders={envProviders ?? NO_PROVIDERS}
                  onConnected={refreshConnections}
                  onBack={managedAvailable ? leaveForm : undefined}
                />
              )}
            </RetryRegion>
          ) : (
            <>
              <RetryRegion
                error={appsError}
                onRetry={() => Promise.all([fetchApps(), byoError === null ? undefined : fetchByo()])}
              >
                {apps === null ? (
                  <div className="flex justify-center py-10">
                    <SaratiLoader size={28} />
                  </div>
                ) : needle ? (
                  // Searching: one flat grid over the whole catalog, connected apps included and flagged.
                  results.length > 0 ? (
                    <AppGrid apps={results} connectedCountBySlug={connectedCountBySlug} onConnected={refreshConnections} />
                  ) : (
                    byoApps !== null &&
                    ownResults.length === 0 && (
                      <p className="text-xs text-center py-6" style={{ color: "var(--orchestr-ink-subtle)" }}>
                        No apps match “{q.trim()}”.
                      </p>
                    )
                  )
                ) : (
                  <div className="flex flex-col gap-4">
                    {popular.length > 0 && (
                      <Section label="Popular">
                        <AppGrid apps={popular} connectedCountBySlug={connectedCountBySlug} onConnected={refreshConnections} />
                      </Section>
                    )}
                    {rest.length > 0 &&
                      (showAll ? (
                        <Section label={`All apps (${available.length})`}>
                          <AppGrid apps={rest} connectedCountBySlug={connectedCountBySlug} onConnected={refreshConnections} />
                        </Section>
                      ) : (
                        <button
                          onClick={() => setShowAll(true)}
                          className="self-start text-[12px] font-medium bg-transparent border-none cursor-pointer px-0 py-1"
                          style={{ color: "var(--orchestr-accent)" }}
                        >
                          Show all {available.length} apps
                        </button>
                      ))}
                  </div>
                )}
              </RetryRegion>

              {/* The BYO escape hatch; hidden when no app exposes a scheme. */}
              <RetryRegion
                error={byoError === null || appsError !== null ? null : `Apps for your own credentials didn't load: ${byoError}`}
                onRetry={fetchByo}
                className="mt-4"
              >
                {needle && byoApps === null && byoError === null && (
                  <div className="flex justify-center py-6">
                    <SaratiLoader size={28} />
                  </div>
                )}
                {ownResults.length > 0 && (
                  <Section label="With your own credentials">
                    <ByoAppGrid
                      apps={ownResults}
                      onPick={(app) => {
                        setFound(app);
                        setMode("byo");
                      }}
                    />
                  </Section>
                )}
                {(byoApps?.length ?? 0) > 0 && (
                  <button
                    onClick={() => setMode("byo")}
                    data-testid="use-own-credentials"
                    className={`block ${ownResults.length > 0 ? "mt-4" : ""} text-[12px] font-medium bg-transparent border-none cursor-pointer px-0 py-1`}
                    style={{ color: "var(--orchestr-accent)" }}
                  >
                    Use your own credentials →
                  </button>
                )}
              </RetryRegion>
            </>
          )}
        </div>
      </motion.div>

      <ConfirmDialog
        open={confirmRemove !== null}
        title={
          confirmRemove
            ? `${(confirmRemove.status ?? "active") === "active" ? "Disconnect" : "Remove"} ${called(confirmRemove)}?`
            : ""
        }
        message={
          confirmRemove && (confirmRemove.status ?? "active") === "pending"
            ? "This connection never finished connecting and isn't used by any step."
            : "Steps and triggers using it stop working until they have another account."
        }
        confirmLabel={confirmRemove && (confirmRemove.status ?? "active") !== "active" ? "Remove" : "Disconnect"}
        destructive
        onConfirm={() => {
          if (confirmRemove) void remove(confirmRemove);
          setConfirmRemove(null);
        }}
        onCancel={() => setConfirmRemove(null)}
      />

      <ConfirmDialog
        open={forceRemove !== null}
        title={
          forceRemove
            ? `Disconnect ${called(forceRemove.connection)}?`
            : ""
        }
        message={
          forceRemove
            ? `This account is assigned to ${referencesLabel(forceRemove.references)} — those runs will fail on it.`
            : ""
        }
        confirmLabel="Disconnect anyway"
        destructive
        onConfirm={() => {
          if (forceRemove) void remove(forceRemove.connection, true);
          setForceRemove(null);
        }}
        onCancel={() => setForceRemove(null)}
      />
    </div>
  );
}

/** One whose key was pasted, so a new key can take the old one's place. */
const isPastedKey = (c: Connection) => c.auth_type === "token";

// "prod (2 workflows), staging" — each referencing environment, with its workflow count when known.
function referencesLabel(references: ConnectionReference[]): string {
  const names = environmentNames(references);
  return references
    .map(({ workflows_affected: count }, i) => (count > 0 ? `${names[i]} (${count} workflow${count === 1 ? "" : "s"})` : names[i]))
    .join(", ");
}

/** One connected-app chip: Test + remove when active, plus a status word and Reconnect when broken; a pasted key can be replaced either way. */
function ConnectionChip({
  connection,
  label,
  account,
  day,
  called,
  reconnecting,
  testing,
  onTest,
  onReconnect,
  onRemove,
  onRename,
}: {
  connection: Connection;
  label: string;
  /** Which account it answered as — health alone cannot tell these apart. */
  account?: AccountIdentity;
  /** When it was connected, where another one here reads the same. */
  day: string | null;
  /** All of that in one line, for its buttons. */
  called: string;
  reconnecting: boolean;
  testing: boolean;
  onTest: () => void;
  onReconnect: () => void;
  onRemove: () => void;
  onRename: (name: string) => Promise<void>;
}) {
  const [renaming, setRenaming] = useState(false);
  const { trouble: meta, dot, says } = connectionHealth(connection);
  // A key nobody can ask about offers no Test, unless it has to be found readable again.
  const testable = connection.checkable !== false || meta !== null;
  const checked = connection.checkable !== false && connection.last_checked_at ? ` — checked ${timeAgo(connection.last_checked_at)}` : "";
  const accountName = account ? accountLabel(account) : null;
  const accountTitle = account ? ` — authorized against ${describeAccount(account)}` : "";
  const pasted = isPastedKey(connection);
  const again = pasted ? "Replace key" : "Reconnect";
  return (
    <span
      className="group inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5 min-h-7 max-w-full py-0.5 pl-2 pr-1.5 rounded-lg"
      style={{
        background: meta ? meta.tint : "var(--orchestr-accent-tint)",
        border: `1px solid ${meta ? meta.color : "var(--orchestr-line)"}`,
      }}
    >
      <span className="inline-flex items-center gap-1.5 min-w-0">
        <span
          aria-hidden
          title={`${says}${checked}${accountTitle}`}
          className="w-1.5 h-1.5 rounded-full shrink-0"
          style={{ background: dot }}
        />
        <NodeIcon nodeType={`${connection.provider}.connection`} size={14} />
        <span className="text-[11.5px] min-w-0 wrap-anywhere" style={{ color: "var(--orchestr-ink)" }}>
          {label}
        </span>
      </span>
      {accountName && (
        <span
          className="text-[10px] max-w-[13ch] truncate"
          style={{ color: "var(--orchestr-ink-subtle)" }}
          title={accountTitle.replace(" — ", "")}
          data-testid={`connection-account-${connection.id}`}
        >
          {accountName}
        </span>
      )}
      {day && (
        <span className="text-[10px]" style={{ color: "var(--orchestr-ink-muted)" }}>
          {day}
        </span>
      )}
      {meta && (
        <span className="inline-flex items-center gap-1.5">
          <span className="text-[10px] font-medium" style={{ color: meta.color }} title={`${says}${checked}`}>
            {meta.label}
          </span>
          <button
            onClick={onReconnect}
            disabled={reconnecting}
            aria-label={pasted ? `Replace key of ${called}` : `Reconnect ${called}`}
            className="inline-flex items-center gap-1 min-h-6 max-sm:min-h-8 text-[10.5px] font-medium bg-transparent border-none cursor-pointer px-1 rounded disabled:cursor-default disabled:opacity-60"
            style={{ color: "var(--orchestr-accent)" }}
          >
            {reconnecting ? <SaratiLoader size={11} /> : pasted ? <KeyRound size={11} /> : <RefreshCw size={11} />}
            {again}
          </button>
        </span>
      )}
      <span className="inline-flex items-center gap-1.5">
        {renaming ? (
          <input
            autoFocus
            defaultValue={connection.display_name ?? ""}
            aria-label={`Name for ${called}`}
            placeholder="e.g. Work Slack"
            className="text-[10.5px] px-1 py-0.5 rounded outline-none w-[110px]"
            style={{ background: "var(--orchestr-field)", border: "1px solid var(--orchestr-line)", color: "var(--orchestr-ink)" }}
            onKeyDown={(e) => {
              if (e.key === "Enter") void onRename((e.target as HTMLInputElement).value).then(() => setRenaming(false));
              if (e.key === "Escape") setRenaming(false);
            }}
            onBlur={(e) => void onRename(e.target.value).then(() => setRenaming(false))}
          />
        ) : (
          <button
            onClick={() => setRenaming(true)}
            aria-label={`Rename ${called}`}
            title="Name this account (e.g. Work Slack vs Personal)"
            className="bg-transparent border-none cursor-pointer p-0.5 rounded opacity-50 hover:opacity-100 transition-opacity"
            style={{ color: "var(--orchestr-ink-muted)" }}
          >
            <Pencil size={11} />
          </button>
        )}
        {pasted && !meta && (
          <button
            onClick={onReconnect}
            aria-label={`Replace key of ${called}`}
            title="Replace its key with a new one"
            className="inline-flex items-center justify-center size-6 max-sm:size-8 bg-transparent border-none cursor-pointer p-0 rounded opacity-50 hover:opacity-100 focus-visible:opacity-100 transition-opacity"
            style={{ color: "var(--orchestr-ink-muted)" }}
          >
            <KeyRound size={11} />
          </button>
        )}
        {testable && (
          <button
            onClick={onTest}
            disabled={testing}
            aria-label={`Test ${called}`}
            title={`Check this connection now${checked}`}
            className="inline-flex items-center gap-1 text-[10.5px] font-medium bg-transparent border-none cursor-pointer px-1 rounded text-[var(--orchestr-ink-subtle)] hover:text-[var(--orchestr-ink)] transition-colors disabled:cursor-default disabled:opacity-60"
          >
            {testing ? <SaratiLoader size={11} /> : <Activity size={11} />}
            Test
          </button>
        )}
        <button
          onClick={onRemove}
          aria-label={`${meta ? "Remove" : "Disconnect"} ${called}`}
          className="bg-transparent border-none cursor-pointer p-0.5 rounded opacity-50 hover:opacity-100 transition-opacity"
          style={{ color: "var(--orchestr-ink-muted)" }}
        >
          <X size={12} />
        </button>
      </span>
      {connection.status_reason && (
        <span className="basis-full pb-0.5 text-[10px]" style={{ color: "var(--orchestr-ink-muted)" }}>
          {connection.status_reason}
        </span>
      )}
    </span>
  );
}

/** A titled block above a grid — keeps Popular / All apps visually distinct. */
function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <div className="text-[11px] font-medium mb-2" style={{ color: "var(--orchestr-ink-muted)" }}>
        {label}
      </div>
      {children}
    </div>
  );
}

/** The responsive icon grid shared by every section (Popular, All, results). */
function AppGrid({
  apps,
  connectedCountBySlug,
  onConnected,
}: {
  apps: ManagedApp[];
  connectedCountBySlug: Map<string, number>;
  onConnected: () => void;
}) {
  return (
    <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(96px, 1fr))" }}>
      {apps.map((app) => (
        <AppTile
          key={app.slug}
          app={app}
          connectedCount={connectedCountBySlug.get(app.slug) ?? 0}
          onConnected={onConnected}
        />
      ))}
    </div>
  );
}

/** One square icon-forward tile. The whole tile is the connect action. */
function AppTile({
  app,
  connectedCount,
  onConnected,
}: {
  app: ManagedApp;
  connectedCount: number;
  onConnected: () => void;
}) {
  const iconType = `${app.slug}.connection`;
  const icon = useNodeIcons((s) => s.icons[iconType]);
  const [connecting, setConnecting] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const connect = async () => {
    if (connecting) return;
    setConnecting(true);
    const id = await connectAppWithFeedback(app.slug, app.name);
    if (mounted.current) setConnecting(false);
    if (id) onConnected();
  };

  return (
    <button
      type="button"
      data-testid={`managed-app-${app.slug}`}
      onClick={() => void connect()}
      aria-disabled={connecting}
      aria-busy={connecting}
      aria-label={connectedCount > 0 ? `Add another ${app.name} account` : `Connect ${app.name}`}
      className="relative flex flex-col items-center justify-center gap-1.5 h-[76px] rounded-xl cursor-pointer transition-colors duration-150 aria-disabled:cursor-default"
      style={{ background: "transparent", border: "1px solid var(--orchestr-line)" }}
      onMouseEnter={(e) => (e.currentTarget.style.borderColor = "var(--orchestr-line-strong)")}
      onMouseLeave={(e) => (e.currentTarget.style.borderColor = "var(--orchestr-line)")}
    >
      {connectedCount > 0 && (
        <span
          aria-hidden
          title="Already connected"
          className="absolute top-1.5 right-1.5 w-1.5 h-1.5 rounded-full"
          style={{ background: "var(--orchestr-success)" }}
        />
      )}
      {connecting ? (
        <SaratiLoader size={18} />
      ) : icon ? (
        <NodeIcon nodeType={iconType} size={24} />
      ) : (
        <span
          aria-hidden
          className="w-6 h-6 rounded flex items-center justify-center text-[13px] font-semibold"
          style={{ background: "var(--orchestr-surface-card)", color: "var(--orchestr-ink-muted)" }}
        >
          {app.name.charAt(0).toUpperCase()}
        </span>
      )}
      <span
        className="text-[11px] leading-tight text-center px-1 line-clamp-2"
        style={{ color: "var(--orchestr-ink-muted)" }}
      >
        {app.name}
      </span>
    </button>
  );
}
