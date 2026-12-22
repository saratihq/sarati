"use client";

import { useCallback, useEffect, useState } from "react";
import { Monitor, Smartphone } from "lucide-react";
import * as api from "@/api/client";
import { Button } from "@/components/ui/button";
import { RetryRegion } from "@/components/ui/retry-region";
import { SettingsRowHeader } from "@/components/ui/settings-row";
import { ROW_PADDING, SettingsList, SettingsSection, SettingsSkeleton } from "@/components/ui/settings-section";
import { describeDevice, isMobileDevice } from "@/lib/device";
import { formatDate, timeAgo } from "@/lib/format";
import { SETTINGS_PAGE } from "@/lib/settingsRoutes";
import { signOut } from "@/lib/signOut";
import { issuerTitle } from "@/lib/signInProviders";
import { useSessionsChanged } from "@/lib/sessionsChanged";
import { toast } from "@/lib/toast";
import { ReverifyDialog } from "./ReverifyDialog";

const SUBTLE = { color: "var(--orchestr-ink-subtle)" } as const;

/** What waits on confirming it's you. */
type Ending = { kind: "one"; session: api.DeviceSession } | { kind: "others" };

function detailLine(s: api.DeviceSession): string {
  const how = s.method === "oidc" ? issuerTitle(s.idp) : "Password";
  const active = s.current ? "Active now" : `Active ${timeAgo(s.last_seen_at)}`;
  return [how, s.ip, `Signed in ${formatDate(s.created_at)}`, active].filter(Boolean).join(" · ");
}

function SessionRows({
  sessions,
  busy,
  onSignOut,
  onSignOutOthers,
}: {
  sessions: api.DeviceSession[];
  busy: string | null;
  onSignOut: (session: api.DeviceSession) => void;
  onSignOutOthers: () => void;
}) {
  const others = sessions.filter((s) => !s.current).length;
  return (
    <>
      <SettingsList as="ul">
        {sessions.map((s) => {
          const Icon = isMobileDevice(s.user_agent) ? Smartphone : Monitor;
          return (
            <li key={s.id} className={ROW_PADDING}>
              <SettingsRowHeader
                icon={<Icon size={16} />}
                label={
                  <>
                    {describeDevice(s.user_agent)}
                    {s.current && (
                      <span className="text-[10px] font-semibold uppercase ml-1" style={SUBTLE}>
                        {" "}This device
                      </span>
                    )}
                  </>
                }
                detail={detailLine(s)}
              >
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy !== null}
                  focusableWhenDisabled
                  pending={busy === s.id}
                  aria-label={s.current ? "Sign out of this device" : `Sign out ${describeDevice(s.user_agent)}`}
                  onClick={() => onSignOut(s)}
                >
                  {busy === s.id ? "Signing out..." : "Sign out"}
                </Button>
              </SettingsRowHeader>
            </li>
          );
        })}
      </SettingsList>
      {others === 0 ? (
        <p className="text-xs m-0 mt-3" style={SUBTLE}>
          You&apos;re signed in only on this device.
        </p>
      ) : (
        <div className="flex justify-end mt-3">
          <Button variant="secondary" size="sm" disabled={busy !== null} focusableWhenDisabled pending={busy === "others"} onClick={onSignOutOthers}>
            {busy === "others" ? "Signing out..." : "Sign out of all other devices"}
          </Button>
        </div>
      )}
    </>
  );
}

/** Security → Where you're signed in: each device signed in to this account, read again at each new `version`; sign one out, or every other. Hidden for a session this instance did not issue. */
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
      else if (e instanceof api.LeftMeanwhile) toast.error(e.title, e.body);
      else toast.error("Couldn't sign it out", e instanceof Error ? e.message : undefined);
    } finally {
      setBusy(null);
    }
  };

  const signOutHere = async (here: api.DeviceSession) => {
    setBusy(here.id);
    try {
      await signOut();
    } catch (e) {
      toast.error("Couldn't sign out", e instanceof Error ? e.message : undefined);
      setBusy(null);
    }
  };

  if (hidden) return null;

  return (
    <SettingsSection id="sessions" title="Where you're signed in">
      <RetryRegion error={error} onRetry={load}>
        {sessions === null ? (
          <SettingsSkeleton label="Loading where you're signed in" rows={1} />
        ) : (
          <SessionRows
            sessions={sessions}
            busy={busy}
            onSignOut={(s) => void (s.current ? signOutHere(s) : end({ kind: "one", session: s }))}
            onSignOutOthers={() => void end({ kind: "others" })}
          />
        )}
      </RetryRegion>

      <ReverifyDialog
        open={waiting !== null}
        why={
          waiting?.kind === "one"
            ? "Signing another device out needs you to confirm it's you."
            : "Signing every other device out needs you to confirm it's you."
        }
        returnTo={SETTINGS_PAGE.security}
        onConfirmed={() => {
          const ending = waiting;
          setWaiting(null);
          if (ending) void end(ending);
        }}
        onCancel={() => setWaiting(null)}
      />
    </SettingsSection>
  );
}
