"use client";

import { useEffect, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { AuthScreen } from "@/components/AuthScreen";
import { AuthHeading, AuthShell } from "@/components/AuthShell";
import { PasswordReset } from "@/components/PasswordReset";
import { Button } from "@/components/ui/button";
import { SaratiLoader } from "@/components/SaratiLogo";
import { clerkEnabled } from "@/lib/config";
import { readLocalSession } from "@/lib/localSession";
import { safeReturnTo } from "@/lib/returnTo";
import { useLocalAuthStatus } from "@/lib/useLocalAuthStatus";

/** Which auth route is asking: they share the local surface but land on different states. */
export type LocalAuthVariant = "signin" | "signup" | "reset";

function AuthNotice({
  title,
  subtitle,
  body,
  action,
}: {
  title: string;
  subtitle: string;
  body: string;
  action?: { label: string; run: () => void };
}) {
  const router = useRouter();
  return (
    <AuthShell title={title}>
      <AuthHeading title={title} subtitle={subtitle} />
      <p className="text-[13px] text-center leading-relaxed m-0 mb-6" style={{ color: "var(--orchestr-ink-subtle)" }}>
        {body}
      </p>
      <Button variant="secondary" className="w-full" onClick={action?.run ?? (() => router.push("/login"))}>
        {action?.label ?? "Back to sign in"}
      </Button>
    </AuthShell>
  );
}

function FinePrint({ children }: { children: ReactNode }) {
  return (
    <p className="text-center text-[11px] mt-6 m-0 leading-relaxed" style={{ color: "var(--orchestr-ink-subtle)" }}>
      {children}
    </p>
  );
}

/** The sign-in screen, coming back to `returnTo` once it signs in. */
const signInHrefFor = (returnTo: string): string =>
  returnTo === "/" ? "/login" : `/login?redirect_url=${encodeURIComponent(returnTo)}`;

const queryParam = (name: string) =>
  typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get(name);

/**
 * Picks the sign-in surface: single sign-on and/or email + password when the service offers them,
 * otherwise `children` — today's Clerk flow, untouched.
 */
export default function LocalAuthGate({ variant, children }: { variant: LocalAuthVariant; children: ReactNode }) {
  const { status, error, retry } = useLocalAuthStatus();
  const router = useRouter();
  const password = status?.enabled === true;
  const sso = status?.oidc === true;
  const local = password || sso;
  const bootstrapping = local && status?.awaiting_bootstrap === true;
  const signedOut = queryParam("signed_out") !== null;

  // A live local session has no business on the sign-in screens; a reset stays open to it, for an address that is paused.
  useEffect(() => {
    if (variant !== "reset" && local && readLocalSession()) router.replace(safeReturnTo());
  }, [local, router, variant]);

  // Not local: a Clerk build shows its own screens for all three cases, including while the answer is
  // still in flight — waiting would put a loader in front of a flow that has none today.
  if (!local || !status) {
    if (clerkEnabled) return <>{children}</>;
    if (!status && !error) {
      return (
        <div className="min-h-screen flex flex-col items-center justify-center gap-4" style={{ background: "var(--orchestr-surface)" }}>
          <SaratiLoader size={48} />
          <p className="text-sm m-0" style={{ color: "var(--orchestr-ink-muted)" }}>
            Checking how this instance signs you in...
          </p>
        </div>
      );
    }
    if (error) {
      return (
        <AuthNotice
          title="Can't reach your instance"
          subtitle="The Sarati server didn't answer"
          body={error}
          action={{ label: "Try again", run: retry }}
        />
      );
    }
    return (
      <AuthNotice
        title="No sign-in configured"
        subtitle="This instance has no way to authenticate you"
        body="Set LOCAL_AUTH_ENABLED=true on the service for email and password, or OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET for single sign-on."
      />
    );
  }

  const done = () => router.replace(safeReturnTo());

  if (variant === "reset") {
    if (password && status.password_reset) {
      return <PasswordReset signInHref={signInHrefFor(safeReturnTo())} onSignedIn={done} />;
    }
    return password ? (
      <AuthNotice
        title="Password reset isn't available"
        subtitle="This instance doesn't send email"
        body="Sarati can't email you a code here, so ask an owner of this Sarati to set a new password for you."
      />
    ) : (
      <AuthNotice
        title="Reset it at your identity provider"
        subtitle="This instance signs in with single sign-on"
        body="Sarati never holds your password. Change it wherever your organization manages sign-in, then continue with single sign-on."
      />
    );
  }

  const screen = {
    status,
    returnTo: safeReturnTo(),
    signInHref: "/login",
    onSignedIn: done,
  };

  if (bootstrapping) {
    return (
      <AuthScreen
        {...screen}
        password={password}
        sso={sso}
        kind="register"
        documentTitle="Create your account"
        title="Welcome to Sarati"
        subtitle={
          password
            ? "You're the first one here — create the owner account for this instance."
            : "You're the first one here — the account you sign in with becomes this instance's owner."
        }
        submitLabel="Create account"
        footer={
          <FinePrint>
            {sso
              ? "After you, everyone your identity provider signs in gets an account of their own. Joining an organization still takes an invite."
              : "This is the only account that can be created without an invite. Everyone after you joins through an invite link."}
          </FinePrint>
        }
      />
    );
  }

  if (variant === "signup") {
    if (!sso) {
      return (
        <AuthNotice
          title="This instance is invite-only"
          subtitle="Its first account already exists"
          body="Ask an owner to invite you — they can send you a join link from Settings → Organization."
        />
      );
    }
    return (
      <AuthScreen
        {...screen}
        password={false}
        sso
        kind="register"
        documentTitle="Create your account"
        title="Create your account"
        subtitle="Sign in through your identity provider — your account is made the first time."
        submitLabel="Create account"
        footer={<FinePrint>Joining an organization takes an invite from one of its owners or admins.</FinePrint>}
      />
    );
  }

  return (
    <AuthScreen
      {...screen}
      password={password}
      sso={sso}
      kind="signin"
      documentTitle="Sign in"
      title="Welcome back"
      subtitle="Sign in to your version-controlled automations"
      submitLabel="Sign in"
      footer={
        sso && signedOut ? (
          <FinePrint>Signed out of Sarati — your identity provider may still be signed in.</FinePrint>
        ) : password ? (
          <FinePrint>Have an invite? Open its link to create your account.</FinePrint>
        ) : null
      }
    />
  );
}
