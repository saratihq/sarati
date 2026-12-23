"use client";

import { useCallback, useEffect, useId, useRef, useState, type Ref } from "react";
import { KeyRound } from "lucide-react";
import * as api from "@/api/client";
import { ProviderMark } from "@/components/ProviderMarks";
import { ReverifyDialog } from "@/components/ReverifyDialog";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { SettingsFailedRow, SettingsRowHeader } from "@/components/ui/settings-row";
import { ROW_PADDING, SettingsList, SettingsSkeletonRow } from "@/components/ui/settings-section";
import { beginProviderFlow, useLeavingState } from "@/lib/providerFlow";
import { SETTINGS_PAGE } from "@/lib/settingsRoutes";
import { dropConnectOffer, PROVIDER_NAME, PROVIDER_TITLE, readConnectOffer } from "@/lib/signInProviders";
import { toast } from "@/lib/toast";
import { useRetryHandBack } from "@/lib/useRetryHandBack";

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

/** Security → How you sign in: `children` (the password row), then each provider the instance offers to connect or disconnect — never the last way in — read again at each new `version`; `onChanged` hears of each connect or disconnect. */
export default function SignInSettings({
  version = 0,
  onChanged,
  children,
}: {
  version?: number;
  onChanged?: () => void;
  children?: React.ReactNode;
}) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [offered, setOffered] = useState<boolean | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [offer, setOffer] = useState<Provider | null>(() => readConnectOffer());
  const firstMethod = useRef<HTMLDivElement>(null);
  const retry = useRetryHandBack(!loadFailed, () => firstMethod.current);

  const load = useCallback(async () => {
    try {
      const status = await api.getLocalAuthStatus();
      if (status.providers.length === 0) {
        setLoadFailed(false);
        return setOffered(false);
      }
      const me = await api.authMe();
      setLoadFailed(false);
      setOffered(true);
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

  if (offered === false && !children) return null;
  const offering = loaded && offer && loaded.providers.includes(offer) && !isConnected(loaded, offer) ? offer : null;

  const methods = () => {
    if (loadFailed) {
      return (
        <SettingsFailedRow
          icon={<KeyRound size={16} />}
          label="Sign-in methods"
          detail="Couldn't load your sign-in methods"
          retrying={retry.retrying}
          onRetry={() => void retry.run(load)}
        />
      );
    }
    if (offered === false) return null;
    if (!loaded) return <SettingsSkeletonRow label="Loading how you sign in" />;
    return loaded.providers.map((provider, at) => (
      <MethodRow
        key={provider}
        ref={at === 0 ? firstMethod : undefined}
        provider={provider}
        link={loaded.signIn.providers[provider] ?? { connected: false, email: null }}
        lastWayIn={lastWayIn(loaded, provider)}
        onChanged={() => {
          if (provider === offer) dismissOffer();
          void load();
          onChanged?.();
        }}
      />
    ));
  };

  return (
    <>
      {offering && <ConnectBanner provider={offering} onDismiss={dismissOffer} />}
      <SettingsList data-sign-in-methods="" className="empty:hidden">
        {children}
        {methods()}
      </SettingsList>
    </>
  );
}

/** After a sign-in a provider couldn't make an account for: the offer to connect that provider to this one. */
function ConnectBanner({ provider, onDismiss }: { provider: Provider; onDismiss: () => void }) {
  return (
    <div
      role="region"
      aria-label={`Connect ${PROVIDER_TITLE[provider]}`}
      className="rounded-lg p-4 mb-3 flex items-center gap-3"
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
  ref?: Ref<HTMLDivElement>;
  provider: Provider;
  link: api.ProviderLink;
  lastWayIn: string | null;
  onChanged: () => void;
}

/** One provider: connected as which address, with Connect or Disconnect. */
function MethodRow({ ref, provider, link, lastWayIn: onlyWayIn, onChanged }: MethodRowProps) {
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
      await beginProviderFlow(provider, { purpose: "link", returnTo: SETTINGS_PAGE.security });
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
      if (err instanceof api.LeftMeanwhile) toast.error(err.title, err.body);
      else toast.error("Couldn't disconnect", err instanceof Error ? err.message : undefined);
      onChanged();
    }
  };

  const afterReverify = () => {
    const waiting = reverifying;
    setReverifying(null);
    void (waiting === "connect" ? connect() : disconnect());
  };

  return (
    <div ref={ref} className={ROW_PADDING}>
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
            disabled={Boolean(onlyWayIn)}
            focusableWhenDisabled
            aria-describedby={onlyWayIn ? whyKept : undefined}
            onClick={() => setConfirming(true)}
          >
            Disconnect
          </Button>
        ) : (
          <Button
            variant="secondary"
            size="sm"
            aria-label={leaving ? `Redirecting to ${title}` : `Connect ${title}`}
            pending={leaving}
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
        returnTo={SETTINGS_PAGE.security}
        onConfirmed={afterReverify}
        onCancel={() => setReverifying(null)}
      />
    </div>
  );
}
