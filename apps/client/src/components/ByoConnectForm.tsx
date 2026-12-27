"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Check, ChevronLeft, Copy, Search } from "lucide-react";
import * as api from "@/api/client";
import type { ByoOAuthClient, Connection, SameOAuthApp } from "@/api/client";
import { deleteConnection } from "@/api/environments";
import {
  connectByoOAuth,
  personalTokenOf,
  shapeDirectCredential,
  type ByoApp,
} from "@/lib/byoConnect";
import { checkConnection } from "@/lib/checkConnection";
import { accountLabel, activeConnections, appDisplayName } from "@/lib/connections";
import { sentenced } from "@/lib/format";
import { pointAt, retireReplaced } from "@/lib/replaceConnection";
import { toast, type ToastKind } from "@/lib/toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import NodeIcon from "./NodeIcon";

/** Bring-your-own-credentials connect surface: app picker, then a form off its `authScheme`. */
export default function ByoConnectForm({
  apps,
  envProviders,
  replaces,
  connections,
  settled,
  onConnected,
  onBack,
}: {
  /** BYO-able apps (SDK apps whose scheme isn't `none`). */
  apps: ByoApp[];
  /** App slugs that also have an env-configured OAuth app (offer our one-click). */
  envProviders: Set<string>;
  /** The connection a new one takes the place of, as it stands now: its app's form opens at once. */
  replaces?: Connection;
  /** The person's connections as last listed. */
  connections: Connection[];
  /** The connections since removed or found working outside this form. */
  settled: ReadonlySet<string>;
  /** A connection stored, or its state changed — refresh the list. */
  onConnected: () => void;
  /** Optional "back to the managed grid" affordance (cloud only). */
  onBack?: () => void;
}) {
  const [chosen, setChosen] = useState<ByoApp | null>(
    () => (replaces ? appToReconnect(replaces, apps) : null),
  );
  // Only the form its Reconnect opened takes its place, never another app's.
  const [replacing, setReplacing] = useState(chosen !== null);

  if (!chosen) {
    return <AppPicker apps={apps} onPick={setChosen} onBack={onBack} />;
  }
  return (
    <AppCredentialForm
      app={chosen}
      hasEnvProvider={envProviders.has(chosen.slug)}
      replaces={replacing ? replaces : undefined}
      connections={connections}
      settled={settled}
      onBack={() => {
        setChosen(null);
        setReplacing(false);
      }}
      onConnected={onConnected}
      onReplaced={() => setReplacing(false)}
    />
  );
}

/** The app whose form a connection is made again in: one made by a sign-in gets that form, whatever its app takes here. */
function appToReconnect({ provider, auth_type }: Connection, apps: ByoApp[]): ByoApp | null {
  const app = apps.find(({ slug }) => slug === provider);
  if (auth_type !== "oauth2" || app?.scheme.type === "oauth2") return app ?? null;
  return { slug: provider, name: app?.name ?? appDisplayName(provider), scheme: { type: "oauth2", scopes: [] } };
}

/** Searchable list of BYO-able apps. */
function AppPicker({
  apps,
  onPick,
  onBack,
}: {
  apps: ByoApp[];
  onPick: (a: ByoApp) => void;
  onBack?: () => void;
}) {
  const [q, setQ] = useState("");
  const needle = q.trim().toLowerCase();
  const results = useMemo(
    () =>
      needle
        ? apps.filter(
            (a) =>
              a.slug.includes(needle) || a.name.toLowerCase().includes(needle),
          )
        : apps,
    [apps, needle],
  );

  return (
    <div className="flex flex-col gap-3">
      {onBack && (
        <button
          onClick={onBack}
          className="self-start inline-flex items-center gap-1 text-[12px] bg-transparent border-none cursor-pointer px-0"
          style={{ color: "var(--orchestr-ink-muted)" }}
        >
          <ChevronLeft size={13} /> Back to one-click connect
        </button>
      )}
      <div
        className="flex items-center gap-2 h-9 px-3 rounded-lg"
        style={{
          background: "var(--orchestr-field)",
          border: "1px solid var(--orchestr-line)",
        }}
      >
        <Search size={13} style={{ color: "var(--orchestr-ink-subtle)" }} />
        <input
          autoFocus
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search apps to connect with your own credentials…"
          aria-label="Search apps"
          className="flex-1 bg-transparent border-none outline-none text-[12px]"
          style={{ color: "var(--orchestr-ink)" }}
        />
      </div>
      {apps.length === 0 ? (
        <p
          className="text-xs py-4 text-center"
          style={{ color: "var(--orchestr-ink-subtle)" }}
        >
          No apps expose a bring-your-own credential form yet.
        </p>
      ) : results.length === 0 ? (
        <p
          className="text-xs py-4 text-center"
          style={{ color: "var(--orchestr-ink-subtle)" }}
        >
          No apps match “{q.trim()}”.
        </p>
      ) : (
        <div
          className="grid gap-2"
          style={{
            gridTemplateColumns: "repeat(auto-fill, minmax(96px, 1fr))",
          }}
        >
          {results.map((app) => (
            <button
              key={app.slug}
              type="button"
              data-testid={`byo-app-${app.slug}`}
              onClick={() => onPick(app)}
              className="relative flex flex-col items-center justify-center gap-1.5 h-[76px] rounded-xl cursor-pointer transition-colors duration-150"
              style={{
                background: "transparent",
                border: "1px solid var(--orchestr-line)",
              }}
              onMouseEnter={(e) =>
                (e.currentTarget.style.borderColor =
                  "var(--orchestr-line-strong)")
              }
              onMouseLeave={(e) =>
                (e.currentTarget.style.borderColor = "var(--orchestr-line)")
              }
            >
              <NodeIcon nodeType={`${app.slug}.connection`} size={24} />
              <span
                className="text-[11px] leading-tight text-center px-1 line-clamp-2"
                style={{ color: "var(--orchestr-ink-muted)" }}
              >
                {app.name}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** How an OAuth app is connected: through the person's own app as kept, the operator's app, a token made in it, or the person's own app newly entered. */
type OAuthWay = "again" | "sign-in" | "token" | "own-app";

/** The way a connection was made. */
function wayOf({ auth_type, oauth_client }: Connection): OAuthWay {
  if (auth_type === "token") return "token";
  if (!oauth_client) return "sign-in";
  return oauth_client.client_id ? "again" : "own-app";
}

/** How a try went, said in the form itself. */
export interface Outcome {
  kind: ToastKind;
  title: string;
  text?: string;
  /** The old connection `text` is about: once that is gone, only the title holds. */
  about?: string;
}

/** The connection a form saved last, by the credential entered for it. */
interface Saved {
  connection: Connection;
  entered: string;
  /** It works, or nobody can tell: either way the next one entered is another account. */
  settled: boolean;
  outcome: Outcome;
}

/** The per-app credential form, rendered from the app's auth scheme. */
export function AppCredentialForm({
  app,
  hasEnvProvider,
  replaces,
  connections,
  settled,
  onBack,
  onConnected,
  onReplaced,
  onDone,
}: {
  app: ByoApp;
  hasEnvProvider: boolean;
  replaces?: Connection;
  connections: Connection[];
  settled: ReadonlySet<string>;
  /** Back to the list of apps, where there is one. */
  onBack?: () => void;
  onConnected: () => void;
  /** A new connection was saved for `replaces`: what is saved next stands for itself. */
  onReplaced?: () => void;
  /** A connection was saved that works, or that nobody can ask about: for a form that has served its purpose then. */
  onDone?: (connection: Connection, outcome: Outcome) => void;
}) {
  const { scheme } = app;
  const personalToken = personalTokenOf(app);
  const [displayName, setDisplayName] = useState(replaces?.display_name ?? "");
  const [token, setToken] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const kept = replaces?.oauth_client;
  // One way at a time, the one it was made by or else the easiest first; the others are links.
  const oauthWays: OAuthWay[] =
    scheme.type === "oauth2"
      ? [
          ...(kept?.client_id ? (["again"] as const) : []),
          ...(hasEnvProvider ? (["sign-in"] as const) : []),
          ...(personalToken ? (["token"] as const) : []),
          "own-app",
        ]
      : [];
  const [picked, setPicked] = useState<OAuthWay>();
  const oauthWay = [picked, replaces && wayOf(replaces)].find((way) => way && oauthWays.includes(way)) ?? oauthWays[0];
  const wayLabels: Record<OAuthWay, string> = {
    again: "Sign in through your own OAuth app again",
    "sign-in": `Sign in with ${app.name} instead`,
    token: "Paste a token instead",
    "own-app": kept?.client_id ? "Change your OAuth app’s details →" : "Use your own OAuth app →",
  };
  const [own, setOwn] = useState<ByoOAuthClient>(() => ({
    client_id: "",
    client_secret: "",
    auth_url: scheme.type === "oauth2" ? (scheme.authUrl ?? "") : "",
    token_url: scheme.type === "oauth2" ? (scheme.tokenUrl ?? "") : "",
    scopes: scheme.type === "oauth2" ? scheme.scopes : [],
    use_pkce: true,
    ...kept,
  }));
  const [scopesText, setScopesText] = useState((own.scopes ?? []).join(" "));

  const [last, setLast] = useState<Saved | null>(null);
  const [notice, setNotice] = useState<Outcome | null>(null);
  // The next one saved here takes the place of one that isn't known to work, as with Reconnect.
  const unsettled = last && !last.settled ? last : null;
  const old = replaces ?? unsettled?.connection;

  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);

  // The answer can come after the dialog was closed.
  const sayElsewhere = (subject: string, { kind, title, text }: Outcome) => {
    if (!shown.current) toast.about(subject, kind, title, text);
  };
  const say = (outcome: Outcome) => {
    setNotice(outcome);
    sayElsewhere(app.slug, outcome);
  };
  const remember = (saved: Saved) => {
    setLast(saved);
    sayElsewhere(saved.connection.id, saved.outcome);
  };

  const refuse = (kept: Connection, why = "") => {
    const reason = why && sentenced(why);
    say({
      kind: "error",
      title: `${app.name} isn't ${replaces ? "reconnected" : "connected"}`,
      text: `${reason} Nothing changed: ${pointAt(kept)} is still there.`.trim(),
    });
  };

  const credential = shapeDirectCredential(scheme, { token, username, password });
  const entered = JSON.stringify(credential);
  const checksAgain = unsettled !== null && unsettled.entered === entered;

  const clear = () => {
    setToken("");
    setUsername("");
    setPassword("");
    setDisplayName("");
    setOwn((before) => ({ ...before, client_secret: "" }));
  };
  // Removed or found working under Connected: nothing said of it holds, and its key isn't entered twice.
  if (last && settled.has(last.connection.id)) {
    setLast(null);
    if (entered === last.entered) clear();
  }

  /** `before` is the one it takes the place of; `named` where nobody was asked for a name: it gets that one's; `unchecked` says why nobody knows whether it works. */
  const connected = async (connection: Connection, before?: Connection, { named = false, unchecked = "" } = {}) => {
    const stays = before ? await retireReplaced(before, connection.id, named) : null;
    const title = unchecked ? `${app.name} is saved` : `Connected ${app.name}`;
    const text = [unchecked, stays && `The old connection is still there. ${stays}`].filter(Boolean).join(" ");
    const outcome: Outcome = stays
      ? { kind: "warning", title, text, about: before?.id }
      : { kind: unchecked ? "info" : "success", title, text };
    remember({ connection, entered, settled: true, outcome });
    clear();
    onReplaced?.();
    if (shown.current) onDone?.(connection, outcome);
  };

  // Says a pasted key works only once its app was asked. It is saved whatever the answer, except that one the app refuses never takes another's place.
  const settle = async (connection: Connection, before?: Connection) => {
    const check = await checkConnection(connection.id).catch((e: unknown) => {
      if (api.isGone(e)) throw e;
      return null;
    });
    if (check?.ok) return connected(connection, before);
    if (check?.unchecked) return connected(connection, before, { unchecked: check.detail });
    const saved = { connection, entered, settled: false };
    if (check && check.status !== "active") {
      const removed = before && (await deleteConnection(connection.id).then(() => true, () => false));
      if (removed) return refuse(before, check.detail);
      const text = [check.detail && sentenced(check.detail), !replaces && "It takes this one's place."].filter(Boolean).join(" ");
      return remember({ ...saved, outcome: { kind: "error", title: `${app.name} is saved, but doesn't work`, text } });
    }
    const why = check?.detail ?? "It couldn't be checked just now. Test it under Connected.";
    const stays = replaces || (before && (await retireReplaced(before, connection.id)));
    const text = stays ? `${why} The old connection stays until you remove it.` : why;
    remember({ ...saved, outcome: { kind: "warning", title: `${app.name} is saved`, text } });
    onReplaced?.();
  };

  const saveNew = async (name: string, before?: Connection) => {
    const connection = await api.createTokenConnection({ provider: app.slug, credential, display_name: name || undefined });
    if (!before) onConnected();
    await settle(connection, before);
  };

  const checkAgain = async ({ connection }: Saved, name: string) => {
    try {
      const named = name === (connection.display_name ?? "") ? connection : await api.renameConnection(connection.id, name || null);
      await settle(named, replaces);
    } catch (e) {
      if (!api.isGone(e)) throw e;
      // Removed elsewhere since, while its key is still in the form.
      await saveNew(name, replaces);
    }
  };

  // Creates a token connection (apiKey / basic / custom / a personal token), then probes it for an immediate verdict.
  const saveToken = async () => {
    if (!credential || busy) return;
    setBusy(true);
    setNotice(null);
    const name = displayName.trim();
    try {
      await (checksAgain ? checkAgain(unsettled, name) : saveNew(name, old));
      onConnected();
    } catch (e) {
      say({ kind: "error", title: `Couldn't connect ${app.name}`, text: e instanceof Error ? e.message : undefined });
    } finally {
      setBusy(false);
    }
  };

  const startOAuth = async (ownClient?: ByoOAuthClient | SameOAuthApp) => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const outcome = await connectByoOAuth(app.slug, ownClient);
      if (outcome.ok) {
        await connected(outcome.connection, old, { named: true });
        onConnected();
      } else if (outcome.reason === "blocked") {
        say({ kind: "error", title: "Sign-in popup was blocked", text: "Allow popups for this site, then try again." });
      } else if (outcome.reason === "start-failed") {
        say({ kind: "error", title: `Couldn't start connecting ${app.name}`, text: outcome.message });
      } else if (outcome.reason === "superseded") {
        const kept = replaces ? `; ${pointAt(replaces)} is still there` : "";
        const text = `Another sign-in took over its window${kept}. If you had approved it already, the new connection shows under Connected.`;
        say({ kind: "info", title: `${app.name} sign-in stopped`, text });
        onConnected();
      } else if (outcome.reason === "timeout") {
        say({ kind: "error", title: `${app.name} sign-in timed out`, text: "Try again." });
      } else if (outcome.message && replaces) {
        refuse(replaces, outcome.message);
      } else if (outcome.message) {
        say({ kind: "error", title: `Couldn't connect ${app.name}`, text: outcome.message });
      } else {
        say({ kind: "info", title: "Sign-in window closed", text: `No ${app.name} connection was added.` });
      }
    } finally {
      setBusy(false);
    }
  };

  const ownClientValid =
    own.client_id.trim() !== "" &&
    own.client_secret.trim() !== "" &&
    own.auth_url.trim() !== "" &&
    own.token_url.trim() !== "";

  const saveLabel = checksAgain ? "Check again" : "Connect";
  const savingLabel = checksAgain ? "Checking…" : "Connecting…";

  const works = last?.settled ? connections.find(({ id }) => id === last.connection.id) : undefined;
  const who = works && (works.display_name || (works.account && accountLabel(works.account)));
  const said = busy ? null : (notice ?? last?.outcome);
  const moot = said?.about !== undefined && !connections.some(({ id }) => id === said.about);
  const outcome = said && (
    <OutcomeNote
      kind={moot ? "success" : said.kind}
      title={!notice && who ? `${said.title} as ${who}` : said.title}
      text={moot ? undefined : said.text}
    />
  );

  return (
    <div className="flex flex-col gap-3">
      {onBack && (
        <button
          onClick={onBack}
          className="self-start inline-flex items-center gap-1 text-[12px] bg-transparent border-none cursor-pointer px-0"
          style={{ color: "var(--orchestr-ink-muted)" }}
        >
          <ChevronLeft size={13} /> All apps
        </button>
      )}

      <div className="flex items-center gap-2">
        <NodeIcon nodeType={`${app.slug}.connection`} size={22} />
        <div
          className="text-[14px] font-semibold"
          style={{ color: "var(--orchestr-ink)" }}
        >
          {replaces ? "Reconnect" : "Connect"} {app.name}
        </div>
      </div>
      {replaces && (
        <Hint>
          {activeConnections([replaces]).length > 0
            ? `The new one is added beside ${pointAt(replaces)}, which works again.`
            : `Once the new one ${replaces.checkable === false ? "is saved" : "works"}, it takes the place of ${pointAt(replaces)}.`}
        </Hint>
      )}

      {/* apiKey / custom / a personal token: one secret field */}
      {(scheme.type === "apiKey" || scheme.type === "custom" || oauthWay === "token") && (
        <CredentialForm onSubmit={saveToken}>
          <Field label={personalToken?.label ?? (scheme.type === "apiKey" ? "API key" : "Secret")}>
            <Input
              type="password"
              autoFocus
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder={personalToken ? "Paste your token" : "Paste your key"}
              aria-describedby={personalToken ? "byo-token-hint" : undefined}
              autoComplete="off"
              data-testid="byo-token"
            />
          </Field>
          {personalToken && (
            <Hint id="byo-token-hint">
              {personalToken.where} It works for triggers and for Sarati’s own {app.name} steps. Steps
              that need a one-click account say so.
            </Hint>
          )}
          {scheme.type === "apiKey" && (
            <Hint>
              Sent as the <code>{scheme.name}</code>{" "}
              {scheme.in === "query" ? "query parameter" : "header"}
              {scheme.prefix ? ` with the “${scheme.prefix}” prefix` : ""}.
            </Hint>
          )}
          {outcome}
          <DisplayNameField value={displayName} onChange={setDisplayName} />
          <div className="flex justify-end pt-1">
            <Button type="submit" variant="ai" size="sm" disabled={!credential} focusableWhenDisabled pending={busy}>
              {busy ? savingLabel : saveLabel}
            </Button>
          </div>
        </CredentialForm>
      )}

      {/* basic: username + password */}
      {scheme.type === "basic" && (
        <CredentialForm onSubmit={saveToken}>
          <Field label="Username">
            <Input
              autoFocus
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              aria-describedby={scheme.usernameHint ? "byo-username-hint" : undefined}
              data-testid="byo-username"
            />
          </Field>
          {scheme.usernameHint && (
            <Hint id="byo-username-hint">{scheme.usernameHint}</Hint>
          )}
          <Field label="Password">
            <Input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              aria-describedby={scheme.passwordHint ? "byo-password-hint" : undefined}
              autoComplete="off"
              data-testid="byo-password"
            />
          </Field>
          {scheme.passwordHint && (
            <Hint id="byo-password-hint">{scheme.passwordHint}</Hint>
          )}
          {outcome}
          <DisplayNameField value={displayName} onChange={setDisplayName} />
          <div className="flex justify-end pt-1">
            <Button type="submit" variant="ai" size="sm" disabled={!credential} focusableWhenDisabled pending={busy}>
              {busy ? savingLabel : saveLabel}
            </Button>
          </div>
        </CredentialForm>
      )}

      {/* oauth2: our app (if configured) and/or the user's own client */}
      {scheme.type === "oauth2" && (
        <>
          {oauthWay !== "token" && outcome}
          {oauthWay === "again" && replaces && (
            <>
              <Hint>
                Through your own OAuth app, with the client ID{" "}
                <code className="[overflow-wrap:anywhere]">{kept?.client_id}</code> and the secret saved with it.
              </Hint>
              <Button
                variant="ai"
                size="sm"
                pending={busy}
                onClick={() => void startOAuth({ same_app_as: replaces.id })}
              >
                {busy ? "Connecting…" : "Sign in again"}
              </Button>
            </>
          )}
          {oauthWay === "sign-in" && (
            <Button
              variant="ai"
              size="sm"
              pending={busy}
              onClick={() => void startOAuth()}
              data-testid="byo-oauth-managed"
            >
              {busy ? "Connecting…" : `Connect with ${app.name}`}
            </Button>
          )}
          {oauthWay === "own-app" && (
            <CredentialForm onSubmit={() => startOAuth(own)}>
              {kept?.client_id ? (
                <Hint>The client secret is never shown, so enter it again.</Hint>
              ) : !hasEnvProvider && (
                <Hint>
                  Register an OAuth app with {app.name}, set its redirect URL to
                  the address below, and paste the client details.
                </Hint>
              )}
              <RedirectUrlField />
              <Field label="Client ID">
                <Input
                  value={own.client_id}
                  onChange={(e) =>
                    setOwn({ ...own, client_id: e.target.value })
                  }
                  data-testid="byo-client-id"
                />
              </Field>
              <Field label="Client secret">
                <Input
                  type="password"
                  value={own.client_secret}
                  onChange={(e) =>
                    setOwn({ ...own, client_secret: e.target.value })
                  }
                  autoComplete="off"
                  data-testid="byo-client-secret"
                />
              </Field>
              <Field label="Authorization URL">
                <Input
                  value={own.auth_url}
                  onChange={(e) => setOwn({ ...own, auth_url: e.target.value })}
                />
              </Field>
              <Field label="Token URL">
                <Input
                  value={own.token_url}
                  onChange={(e) =>
                    setOwn({ ...own, token_url: e.target.value })
                  }
                />
              </Field>
              <Field label="Scopes">
                <Input
                  value={scopesText}
                  onChange={(e) => {
                    setScopesText(e.target.value);
                    setOwn({
                      ...own,
                      scopes: e.target.value.split(/[\s,]+/).filter(Boolean),
                    });
                  }}
                  placeholder="space or comma separated"
                />
              </Field>
              <div className="flex justify-end">
                <Button type="submit" variant="ai" size="sm" disabled={!ownClientValid} focusableWhenDisabled pending={busy} data-testid="byo-oauth-own">
                  {busy ? "Connecting…" : "Connect"}
                </Button>
              </div>
            </CredentialForm>
          )}
          {oauthWays
            .filter((way) => way !== oauthWay)
            .map((way) => (
              <button
                key={way}
                onClick={() => setPicked(way)}
                className="self-start text-[12px] bg-transparent border-none cursor-pointer px-0"
                style={{ color: "var(--orchestr-accent)" }}
              >
                {wayLabels[way]}
              </button>
            ))}
        </>
      )}

      {scheme.type === "none" && (
        <Hint>
          {app.name} needs no credentials — add it to a workflow directly.
        </Hint>
      )}
    </div>
  );
}

const OUTCOME_COLOR: Record<ToastKind, string> = {
  success: "var(--orchestr-success)",
  error: "var(--orchestr-danger)",
  warning: "var(--orchestr-warning)",
  info: "var(--orchestr-ink)",
};

function OutcomeNote({ kind, title, text }: Outcome) {
  return (
    <div role={kind === "error" ? "alert" : "status"} data-testid="byo-outcome" className="text-[12px] wrap-anywhere">
      <p className="m-0 font-medium" style={{ color: OUTCOME_COLOR[kind] }}>
        {title}
      </p>
      {text && (
        <p className="m-0 mt-0.5" style={{ color: "var(--orchestr-ink-muted)" }}>
          {text}
        </p>
      )}
    </div>
  );
}

function CredentialForm({ onSubmit, children }: { onSubmit: () => Promise<void>; children: ReactNode }) {
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        void onSubmit();
      }}
    >
      {children}
    </form>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span
        className="text-[11px] font-medium"
        style={{ color: "var(--orchestr-ink-muted)" }}
      >
        {label}
      </span>
      {children}
    </label>
  );
}

function Hint({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <p
      id={id}
      className="text-[11px] m-0"
      style={{ color: "var(--orchestr-ink-subtle)" }}
    >
      {children}
    </p>
  );
}

/** The redirect URL to register with the user's own OAuth app; the callback is a route on this app. */
function RedirectUrlField() {
  const [copied, setCopied] = useState(false);
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const url = `${origin}/integrations/callback`;
  return (
    <Field label="Redirect URL">
      <div className="flex items-center gap-1.5">
        <code
          className="flex-1 min-w-0 truncate text-[11px] px-2 py-1.5 rounded-md"
          style={{ background: "var(--orchestr-surface-raised)", color: "var(--orchestr-ink-muted)" }}
          title={url}
        >
          {url}
        </code>
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard.writeText(url);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          }}
          className="shrink-0 inline-flex items-center gap-1 text-[11px] bg-transparent border-none cursor-pointer px-1"
          style={{ color: "var(--orchestr-ink-muted)" }}
          data-testid="byo-redirect-copy"
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
    </Field>
  );
}

function DisplayNameField({
  value,
  onChange,
}: {
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <Field label="Name (optional)">
      <Input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="e.g. Work account"
      />
    </Field>
  );
}
