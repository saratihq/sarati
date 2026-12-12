"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { KeyRound } from "lucide-react";
import * as api from "@/api/client";
import { ProviderMark } from "@/components/ProviderMarks";
import { ReverifyDialog } from "@/components/ReverifyDialog";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { SettingsRowHeader } from "@/components/ui/settings-row";
import { beginProviderFlow, useLeavingState } from "@/lib/providerFlow";
import { dropConnectOffer, PROVIDER_NAME, PROVIDER_TITLE, readConnectOffer } from "@/lib/signInProviders";
import { toast } from "@/lib/toast";

const ROW_STYLE = { background: "var(--orchestr-surface-card)", border: "1px solid var(--orchestr-line)" } as const;

type Provider = api.SignInProvider;

interface Loaded {
  providers: Provider[];
  signIn: api.SignInMethods;
  passwordsOn: boolean;
}

const isConnected = (loaded: Loaded, provider: Provider) => loaded.signIn.providers[provider]?.connected === true;

/** Why disconnecting `provider` would leave the account without a way in, or null when another remains. */
function lastWayIn(loaded: Loaded, provider: Provider): string | null {
  if (loaded.providers.some((other) => other !== provider && isConnected(loaded, other))) return null;
  if (loaded.signIn.password && loaded.passwordsOn) return null;
  return loaded.signIn.password
    ? "Password sign-in is off on this instance, so it's your only way in."
    : "It's your only way in, so connect another one before disconnecting it.";
}

function SkeletonRow() {
  return (
    <div role="status" aria-label="Loading how you sign in" className="rounded-lg p-5 mt-2 flex items-center gap-4" style={ROW_STYLE}>
      <div className="w-10 h-10 rounded-lg shrink-0 animate-pulse" style={{ background: "var(--orchestr-accent-tint)" }} />
      <div className="flex-1 flex flex-col gap-2">
        <div className="h-3 w-28 rounded animate-pulse" style={{ background: "var(--orchestr-accent-tint)" }} />
        <div className="h-2.5 w-48 rounded animate-pulse" style={{ background: "var(--orchestr-accent-tint)" }} />
      </div>
    </div>
  );
}

/** Profile → Sign-in methods: connect each provider the instance offers, or disconnect it — never the last way in — read again at each new `version`; `onChanged` hears of each connect or disconnect. */
export default function SignInSettings({ version = 0, onChanged }: { version?: number; onChanged?: () => void }) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [offered, setOffered] = useState<boolean | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [offer, setOffer] = useState<Provider | null>(() => readConnectOffer());

  const load = useCallback(async () => {
    setLoadFailed(false);
    try {
      const status = await api.getLocalAuthStatus();
      setOffered(status.providers.length > 0);
      if (status.providers.length === 0) return;
      const me = await api.authMe();
      setLoaded({ providers: status.providers, signIn: me.sign_in, passwordsOn: status.enabled });
    } catch {
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    // Mount data-fetch, again at each new `version`: load() setStates only after its await, so it is a real effect.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load, version]);

  const dismissOffer = () => {
    dropConnectOffer();
    setOffer(null);
  };

  if (offered === false) return null;
  if (loadFailed) {
    return (
      <div className="rounded-lg p-5 mt-2" style={ROW_STYLE}>
        <SettingsRowHeader icon={<KeyRound size={16} />} label="Sign-in methods" detail="Couldn't load your sign-in methods" failed>
          <Button variant="secondary" size="sm" onClick={() => void load()}>
            Retry
          </Button>
        </SettingsRowHeader>
      </div>
    );
  }
  if (!loaded) return <SkeletonRow />;
  const offering = offer && loaded.providers.includes(offer) && !isConnected(loaded, offer) ? offer : null;

  return (
    <div className="mt-2 flex flex-col gap-2">
      {offering && <ConnectBanner provider={offering} onDismiss={dismissOffer} />}
      {loaded.providers.map((provider) => (
        <MethodRow
          key={provider}
          provider={provider}
          link={loaded.signIn.providers[provider] ?? { connected: false, email: null }}
          lastWayIn={lastWayIn(loaded, provider)}
          onChanged={() => {
            if (provider === offer) dismissOffer();
            void load();
            onChanged?.();
          }}
        />
      ))}
    </div>
  );
}

/** After a sign-in a provider couldn't make an account for: the offer to connect that provider to this one. */
function ConnectBanner({ provider, onDismiss }: { provider: Provider; onDismiss: () => void }) {
  return (
    <div
      role="region"
      aria-label={`Connect ${PROVIDER_TITLE[provider]}`}
      className="rounded-lg p-4 flex items-center gap-3"
      style={{ background: "var(--orchestr-ai-tint)", border: "1px solid var(--orchestr-line)" }}
    >
      <ProviderMark provider={provider} />
      <p className="flex-1 text-xs m-0" style={{ color: "var(--orchestr-ink)" }}>
        Connect {PROVIDER_TITLE[provider]} below to sign in with it next time.
      </p>
      <Button variant="ghost" size="sm" onClick={onDismiss}>
        Not now
      </Button>
    </div>
  );
}

interface MethodRowProps {
  provider: Provider;
  link: api.ProviderLink;
  lastWayIn: string | null;
  onChanged: () => void;
}

/** One provider: connected as which address, with Connect or Disconnect. */
function MethodRow({ provider, link, lastWayIn: onlyWayIn, onChanged }: MethodRowProps) {
  const [error, setError] = useState<string | null>(null);
  const [leaving, setLeaving] = useLeavingState();
  const [confirming, setConfirming] = useState(false);
  const [reverifying, setReverifying] = useState<"connect" | "disconnect" | null>(null);
  const title = PROVIDER_TITLE[provider];
  const whyKept = useId();

  const connect = async () => {
    setError(null);
    setLeaving(true);
    try {
      await beginProviderFlow(provider, { purpose: "link", returnTo: "/settings" });
    } catch (err) {
      setLeaving(false);
      if (err instanceof api.ApiError && err.code === "reauth_required") return setReverifying("connect");
      setError(err instanceof Error ? err.message : `${title} couldn't be connected. Try again.`);
    }
  };

  const disconnect = async () => {
    setConfirming(false);
    try {
      await api.unlinkProvider(provider);
      toast.success(`${title} disconnected`, `You no longer sign in with ${PROVIDER_NAME[provider]}.`);
      onChanged();
    } catch (err) {
      if (err instanceof api.ApiError && err.code === "reauth_required") return setReverifying("disconnect");
      toast.error("Couldn't disconnect", err instanceof Error ? err.message : undefined);
      onChanged();
    }
  };

  const afterReverify = () => {
    const waiting = reverifying;
    setReverifying(null);
    void (waiting === "connect" ? connect() : disconnect());
  };

  return (
    <div className="rounded-lg p-5" style={ROW_STYLE}>
      <SettingsRowHeader
        icon={<ProviderMark provider={provider} className="size-5 text-[var(--orchestr-ink)]" />}
        label={title}
        detail={
          link.connected
            ? link.email
              ? `Connected as ${link.email}`
              : "Connected"
            : `Not connected — connect it to sign in with ${PROVIDER_NAME[provider]}`
        }
      >
        {link.connected ? (
          <Button
            variant="secondary"
            size="sm"
            aria-label={`Disconnect ${title}`}
            aria-disabled={onlyWayIn ? true : undefined}
            aria-describedby={onlyWayIn ? whyKept : undefined}
            className="aria-disabled:opacity-50 aria-disabled:cursor-not-allowed"
            onClick={() => !onlyWayIn && setConfirming(true)}
          >
            Disconnect
          </Button>
        ) : (
          <Button
            variant="secondary"
            size="sm"
            aria-label={leaving ? `Redirecting to ${title}` : `Connect ${title}`}
            disabled={leaving}
            onClick={() => void connect()}
          >
            {leaving ? "Redirecting..." : "Connect"}
          </Button>
        )}
      </SettingsRowHeader>

      {link.connected && onlyWayIn && (
        <p id={whyKept} className="text-[11px] mt-3 m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
          {onlyWayIn}
        </p>
      )}

      {!link.connected && error && (
        <p className="text-xs mt-3 m-0" role="alert" style={{ color: "var(--orchestr-danger)" }}>
          {error}
        </p>
      )}

      <ConfirmDialog
        open={confirming}
        title={`Disconnect ${title}?`}
        message={`You won't be able to sign in with ${PROVIDER_NAME[provider]} until you connect it again here, and any other device signed in with it will be signed out.`}
        confirmLabel="Disconnect"
        onConfirm={() => void disconnect()}
        onCancel={() => setConfirming(false)}
      />
      <ReverifyDialog
        open={reverifying !== null}
        why={reverifying === "connect" ? `Connecting ${title} needs you to confirm it's you.` : `Disconnecting ${title} needs you to confirm it's you.`}
        returnTo="/settings"
        onConfirmed={afterReverify}
        onCancel={() => setReverifying(null)}
      />
    </div>
  );
}
