"use client";

import { useCallback, useEffect, useState } from "react";
import { Monitor, Smartphone } from "lucide-react";
import * as api from "@/api/client";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ui/inline-error";
import { describeDevice, isMobileDevice } from "@/lib/device";
import { formatDate, timeAgo } from "@/lib/format";
import { issuerTitle } from "@/lib/signInProviders";
import { useSessionsChanged } from "@/lib/sessionsChanged";
import { toast } from "@/lib/toast";
import { ReverifyDialog } from "./ReverifyDialog";

const ROW_STYLE = { background: "var(--orchestr-surface-card)", border: "1px solid var(--orchestr-line)" } as const;
const SUBTLE = { color: "var(--orchestr-ink-subtle)" } as const;

/** What waits on confirming it's you. */
type Ending = { kind: "one"; session: api.DeviceSession } | { kind: "others" };

function detailLine(s: api.DeviceSession): string {
  const how = s.method === "oidc" ? issuerTitle(s.idp) : "Password";
  const active = s.current ? "Active now" : `Active ${timeAgo(s.last_seen_at)}`;
  return [how, s.ip, `Signed in ${formatDate(s.created_at)}`, active].filter(Boolean).join(" · ");
}

function SkeletonRow() {
  return (
    <div
      role="status"
      aria-label="Loading where you're signed in"
      className="rounded-lg p-5 flex items-center gap-4"
      style={ROW_STYLE}
    >
      <div className="w-10 h-10 rounded-lg shrink-0 animate-pulse" style={{ background: "var(--orchestr-accent-tint)" }} />
      <div className="flex-1 flex flex-col gap-2">
        <div className="h-3 w-32 rounded animate-pulse" style={{ background: "var(--orchestr-accent-tint)" }} />
        <div className="h-2.5 w-56 rounded animate-pulse" style={{ background: "var(--orchestr-accent-tint)" }} />
      </div>
    </div>
  );
}

/** Settings → Where you're signed in: each device signed in to this account, read again at each new `version`; sign one out, or every other. Hidden for a session this instance did not issue. */
export default function SessionsSettings({ version = 0 }: { version?: number }) {
  const [sessions, setSessions] = useState<api.DeviceSession[] | null>(null);
  const [hidden, setHidden] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [waiting, setWaiting] = useState<Ending | null>(null);

  const load = useCallback(async () => {
    try {
      setSessions(await api.listSessions());
      setError(null);
    } catch (e) {
      if (e instanceof api.ApiError && e.code === "session_required") setHidden(true);
      else setError(e instanceof Error ? e.message : "Couldn't load where you're signed in");
    }
  }, []);

  useEffect(() => {
    // Mount data-fetch, again at each new `version`: load() setStates only after its await, so it is a real effect.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load, version]);
  useSessionsChanged(load);

  const end = async (ending: Ending) => {
    setBusy(ending.kind === "one" ? ending.session.id : "others");
    try {
      if (ending.kind === "one") {
        await api.endSession(ending.session.id);
        toast.success(`Signed out ${describeDevice(ending.session.user_agent)}`);
      } else {
        const { revoked } = await api.endOtherSessions();
        toast.success(revoked === 1 ? "Signed out 1 other device" : `Signed out ${revoked} other devices`);
      }
      await load();
    } catch (e) {
      if (e instanceof api.ApiError && e.code === "reauth_required") setWaiting(ending);
      else if (e instanceof api.ApiError && e.code === "session_not_found") await load();
      else toast.error("Couldn't sign it out", e instanceof Error ? e.message : undefined);
    } finally {
      setBusy(null);
    }
  };

  const signOutHere = async (here: api.DeviceSession) => {
    setBusy(here.id);
    try {
      await api.signOut();
    } catch (e) {
      toast.error("Couldn't sign out", e instanceof Error ? e.message : undefined);
      setBusy(null);
    }
  };

  if (hidden) return null;
  const others = sessions?.filter((s) => !s.current).length ?? 0;

  return (
    <section className="mb-10" aria-labelledby="sessions-heading">
      <h2
        id="sessions-heading"
        className="text-xs text-[var(--orchestr-ink-muted)] font-semibold uppercase tracking-wider mb-4"
      >
        Where you&apos;re signed in
      </h2>
      {error && <InlineError message={error} onRetry={() => void load()} />}
      {!error && sessions === null && <SkeletonRow />}
      {!error && sessions && (
        <div className="flex flex-col gap-2">
          <ul className="flex flex-col gap-2 m-0 p-0 list-none">
            {sessions.map((s) => {
              const Icon = isMobileDevice(s.user_agent) ? Smartphone : Monitor;
              return (
                <li key={s.id} className="rounded-lg p-5 flex items-center gap-4" style={ROW_STYLE}>
                  <div
                    className="w-10 h-10 rounded-lg flex items-center justify-center shrink-0"
                    style={{ background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink-muted)" }}
                  >
                    <Icon size={16} />
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium truncate m-0" style={{ color: "var(--orchestr-ink)" }}>
                      {describeDevice(s.user_agent)}
                      {s.current && (
                        <span className="text-[10px] font-semibold uppercase ml-1" style={SUBTLE}>
                          {" "}This device
                        </span>
                      )}
                    </p>
                    <p className="text-xs mt-0.5 m-0 truncate" style={SUBTLE}>
                      {detailLine(s)}
                    </p>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={busy !== null}
                    aria-label={s.current ? "Sign out of this device" : `Sign out ${describeDevice(s.user_agent)}`}
                    onClick={() => void (s.current ? signOutHere(s) : end({ kind: "one", session: s }))}
                  >
                    {busy === s.id ? "Signing out..." : "Sign out"}
                  </Button>
                </li>
              );
            })}
          </ul>
          {others === 0 ? (
            <p className="text-xs m-0 mt-1" style={SUBTLE}>
              You&apos;re signed in only on this device.
            </p>
          ) : (
            <div className="flex justify-end mt-1">
              <Button
                variant="secondary"
                size="sm"
                disabled={busy !== null}
                onClick={() => void end({ kind: "others" })}
              >
                {busy === "others" ? "Signing out..." : "Sign out of all other devices"}
              </Button>
            </div>
          )}
        </div>
      )}

      <ReverifyDialog
        open={waiting !== null}
        why={
          waiting?.kind === "one"
            ? "Signing another device out needs you to confirm it's you."
            : "Signing every other device out needs you to confirm it's you."
        }
        returnTo="/settings"
        onConfirmed={() => {
          const ending = waiting;
          setWaiting(null);
          if (ending) void end(ending);
        }}
        onCancel={() => setWaiting(null)}
      />
    </section>
  );
}
