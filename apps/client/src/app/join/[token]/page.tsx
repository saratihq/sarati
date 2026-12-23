"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { AlertTriangle, Building2, MailCheck } from "lucide-react";
import * as api from "@/api/client";
import type { OrgRole } from "@/api/client";
import { AuthScreen } from "@/components/AuthScreen";
import { ServiceUnreachable } from "@/components/ServiceUnreachable";
import { useSignOut } from "@/components/SignOutQuestion";
import { Button } from "@/components/ui/button";
import { authErrorOf } from "@/lib/authErrors";
import { confirmEmailHref, needsConfirmedEmail } from "@/lib/confirmEmail";
import { readLocalSession } from "@/lib/localSession";
import { openWorkspace } from "@/lib/ownPage";
import { useDocumentTitle } from "@/lib/useDocumentTitle";
import { placeList, providerList } from "@/lib/signInProviders";
import { useLocalAuthStatus } from "@/lib/useLocalAuthStatus";
import { SaratiLoader } from "@/components/SaratiLogo";

const CARD_STYLE = {
  background: "var(--orchestr-surface-card)",
  border: "1px solid var(--orchestr-line)",
} as const;

/** Whether the service itself turned the invite down, rather than failing, being busy or never answering. */
const refused = (e: unknown): boolean => e instanceof api.ApiError && e.status < 500 && e.status !== 429;

const errorOf = (e: unknown): Error => (e instanceof Error ? e : new Error("This invite link is invalid or has expired."));

/**
 * Invite landing page. Mount only PREVIEWS the invite — accepting consumes the token and fires on
 * "Join" alone.
 *
 * On a self-hosted instance the invitee may have no account at all, in which case the page registers
 * them against the invite instead — confirming their address with an emailed code when the instance
 * sends mail — or signs them in through Google, GitHub or single sign-on carrying it; either way the
 * service accepts it as part of the sign-in.
 */
export default function JoinPage() {
  const params = useParams();
  const token = typeof params.token === "string" ? params.token : "";
  const router = useRouter();
  const here = `/join/${encodeURIComponent(token)}`;
  const { signOutHere, signingOut, question } = useSignOut(undefined, here);

  const { status, error: statusError, retry } = useLocalAuthStatus();
  const [signedIn] = useState(() => Boolean(readLocalSession()));
  const [preview, setPreview] = useState<{ org_name: string; role: OrgRole } | null>(null);
  // Whoever is signed in already belongs to the org the link names.
  const [member, setMember] = useState<{ org_id: string; name: string } | null>(null);
  const [error, setError] = useState<string | null>(() =>
    token ? null : "This invite link is missing its token.",
  );
  // An invite for another address is not spent: the message says what to do instead of asking for a fresh link.
  const [notYours, setNotYours] = useState(false);
  const [confirmFirst, setConfirmFirst] = useState<{ mailOn: boolean } | null>(null);
  const [joining, setJoining] = useState(false);
  // What got no usable answer: a Join may still have gone through, so it is the Join that is sent again.
  const [unanswered, setUnanswered] = useState<{ asked: "preview" | "join"; error: Error } | null>(null);
  const [attempt, setAttempt] = useState(0);
  // Once Join or "Try again" was pressed, the button that held focus goes, so the next card's heading takes it.
  const [pressed, setPressed] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  // The attempt whose preview was last asked for: StrictMode's second mount asks for no other, and an earlier one's late answer is dropped.
  const previewed = useRef(-1);

  // Signed out, "accept" and "register" can't be told apart without the status, so neither card renders until it lands.
  const resolving = !signedIn && !status;
  const open = (status?.open_signup?.length ?? 0) > 0;
  // Open to sign-up without mail, anyone can make an invite to any address, so a password through one proves nothing.
  const password = status?.enabled === true && !(open && status?.email_delivery === false);
  const providers = status?.providers ?? [];
  const needsAccount = (password || providers.length > 0) && !signedIn;
  // The sign-up form works without the invite's name, so it waits for the preview's answer or its limit, and never gives way to its failure.
  const formReady = needsAccount && Boolean(preview || unanswered);
  const silent = resolving ? statusError : needsAccount ? null : (unanswered?.error ?? null);
  const unreachable = error ? null : silent;
  useDocumentTitle(unreachable ? authErrorOf(unreachable).title : "Join organization");
  // Where sign-up is open, an invite that can't be used is not the end: the visitor can make an account of their own.
  const withoutInvite = needsAccount && open ? "/signup" : undefined;
  // A dead link names no address, so it offers an account of their own only where no allow-list narrows who may make one.
  const deadLinkWithoutInvite = status?.open_signup_narrowed ? undefined : withoutInvite;

  // Unauthenticated by design, so this runs even for an invitee with no account yet.
  useEffect(() => {
    if (!token || previewed.current === attempt) return;
    previewed.current = attempt;
    (async () => {
      try {
        const asked = api.previewOrgInvite(token);
        // Asked beside the preview, whose failure is read only once it's known that no membership answers instead.
        const [membership] = await Promise.allSettled([signedIn ? api.memberThroughInvite(token) : null, asked]);
        if (previewed.current !== attempt) return;
        if (membership.status === "fulfilled" && membership.value) return setMember(membership.value);
        const { org_name, role } = await asked.catch((e: unknown) => {
          throw refused(e) && membership.status === "rejected" ? membership.reason : e;
        });
        setPreview({ org_name, role });
      } catch (e) {
        if (previewed.current !== attempt) return;
        if (refused(e)) setError(errorOf(e).message);
        else setUnanswered({ asked: "preview", error: errorOf(e) });
      }
    })();
  }, [token, attempt, signedIn]);

  const card = unreachable ? null : error ? "refusal" : member ? "member" : preview && !resolving ? "join" : null;
  useLayoutEffect(() => {
    if (pressed) heading.current?.focus();
  }, [pressed, card]);

  const openOrg = (orgId: string) => {
    setJoining(true);
    openWorkspace(orgId);
  };

  const join = async () => {
    setJoining(true);
    try {
      openWorkspace((await api.acceptOrgInvite(token)).org_id);
    } catch (e) {
      setJoining(false);
      if (!refused(e)) return setUnanswered({ asked: "join", error: errorOf(e) });
      setNotYours(e instanceof api.ApiError && (e.code?.startsWith("invite_email_") ?? false));
      setConfirmFirst(needsConfirmedEmail(e));
      setError(errorOf(e).message);
      setPressed(true);
    }
  };

  const tryAgain = () => {
    setPressed(true);
    setUnanswered(null);
    // The service answers a member's Join with the workspace, though the invite it spent has no preview left.
    if (unanswered?.asked === "join") return void join();
    setAttempt((n) => n + 1);
    retry();
  };

  // The sign-in already accepted the invite.
  const enterAsNewMember = (grant: api.LocalSessionGrant | null) => openWorkspace(grant?.joined_org_id ?? null);

  if (unreachable) return <ServiceUnreachable error={unreachable} onRetry={tryAgain} />;

  if (!error && formReady && status) {
    const providerMayBeSignedIn = providers.length > 0 && new URLSearchParams(window.location.search).has("signed_out");
    return (
      <AuthScreen
        password={password}
        providers={providers}
        kind="register"
        documentTitle="Join organization"
        title={preview ? `Join ${preview.org_name}` : "You've been invited"}
        subtitle={
          <>
            {preview && (
              <>
                {"You're invited as "}
                <span className="capitalize" style={{ color: "var(--orchestr-ink)" }}>
                  {preview.role}
                </span>
                {". "}
              </>
            )}
            {password
              ? "Create your account with the email address the invite was sent to."
              : `Continue with ${providerList(providers)}. The invite is for the account at the email address it was sent to.`}
          </>
        }
        submitLabel="Create account & join"
        status={status}
        retried={pressed}
        inviteToken={token}
        returnTo={here}
        signInHref={`/login?redirect_url=${encodeURIComponent(here)}`}
        withoutInviteHref={withoutInvite}
        onSignedIn={enterAsNewMember}
        footer={
          <p className="text-center text-xs mt-6 m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
            {"Already have an account? "}
            <Link
              href={`/login?redirect_url=${encodeURIComponent(here)}`}
              className="underline underline-offset-2"
              style={{ color: "var(--orchestr-ink-muted)" }}
            >
              Sign in
            </Link>
            {providerMayBeSignedIn && (
              <span className="block mt-2">Signed out of Sarati — {placeList(providers)} may still be signed in.</span>
            )}
          </p>
        }
      />
    );
  }

  return (
    <div
      className="min-h-screen flex items-center justify-center px-4"
      style={{ background: "var(--orchestr-surface)", color: "var(--orchestr-ink)" }}
    >
      {error && confirmFirst ? (
        <div className="rounded-2xl p-8 max-w-[420px] w-full text-center" style={CARD_STYLE}>
          <div
            className="w-10 h-10 rounded-xl mx-auto mb-4 flex items-center justify-center"
            style={{ background: "var(--orchestr-warning-tint)", color: "var(--orchestr-warning)" }}
          >
            <MailCheck size={18} />
          </div>
          <h1 ref={heading} tabIndex={-1} className="text-[16px] font-semibold m-0 mb-1.5" style={{ outline: "none" }}>
            Confirm your email first
          </h1>
          <p role="alert" className="text-[13px] m-0 mb-6 leading-relaxed" style={{ color: "var(--orchestr-ink-muted)" }}>
            {error}
          </p>
          {confirmFirst.mailOn ? (
            <div className="flex items-center justify-center gap-2">
              <Button variant="ghost" onClick={() => router.push("/")}>
                Not now
              </Button>
              <Button variant="ai" onClick={() => router.push(confirmEmailHref(token))}>
                Confirm your email
              </Button>
            </div>
          ) : (
            <Button variant="secondary" onClick={() => router.push("/")}>
              Go to dashboard
            </Button>
          )}
        </div>
      ) : error ? (
        <div className="rounded-2xl p-8 max-w-[420px] w-full text-center" style={CARD_STYLE}>
          <div
            className="w-10 h-10 rounded-xl mx-auto mb-4 flex items-center justify-center"
            style={{ background: "var(--orchestr-warning-tint)", color: "var(--orchestr-warning)" }}
          >
            <AlertTriangle size={18} />
          </div>
          <h1 ref={heading} tabIndex={-1} className="text-[16px] font-semibold m-0 mb-1.5" style={{ outline: "none" }}>
            This invite can&apos;t be used
          </h1>
          <p
            role="alert"
            className={`text-[13px] m-0 leading-relaxed ${notYours ? "mb-6" : "mb-2"}`}
            style={{ color: "var(--orchestr-ink-muted)" }}
          >
            {error}
          </p>
          {!notYours && (
            <p className="text-[13px] m-0 mb-6 leading-relaxed" style={{ color: "var(--orchestr-ink-subtle)" }}>
              Ask whoever invited you for a fresh link — invites expire and can only be used once.
            </p>
          )}
          {notYours ? (
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button variant="ghost" onClick={() => router.push("/")} disabled={signingOut} focusableWhenDisabled>
                Go to dashboard
              </Button>
              <Button variant="ai" onClick={() => void signOutHere()} pending={signingOut}>
                {signingOut ? "Signing out…" : "Sign out"}
              </Button>
            </div>
          ) : deadLinkWithoutInvite ? (
            <Button variant="ai" onClick={() => router.push(deadLinkWithoutInvite)}>
              Continue without the invite
            </Button>
          ) : (
            <Button variant="secondary" onClick={() => router.push("/")}>
              Go to dashboard
            </Button>
          )}
          {question}
        </div>
      ) : member ? (
        <div className="rounded-2xl p-8 max-w-[420px] w-full text-center" style={CARD_STYLE}>
          <div
            className="w-11 h-11 rounded-xl mx-auto mb-4 flex items-center justify-center"
            style={{ background: "var(--orchestr-accent-tint-strong)", color: "var(--orchestr-ink)" }}
          >
            <Building2 size={20} />
          </div>
          <h1 ref={heading} tabIndex={-1} className="text-[17px] font-semibold m-0 mb-6" style={{ outline: "none" }}>
            You&apos;re already in {member.name}
          </h1>
          <Button variant="ai" onClick={() => openOrg(member.org_id)} pending={joining}>
            {joining ? "Opening..." : `Open ${member.name}`}
          </Button>
        </div>
      ) : preview && !resolving ? (
        <div className="rounded-2xl p-8 max-w-[420px] w-full text-center" style={CARD_STYLE}>
          <div
            className="w-11 h-11 rounded-xl mx-auto mb-4 flex items-center justify-center"
            style={{ background: "var(--orchestr-accent-tint-strong)", color: "var(--orchestr-ink)" }}
          >
            <Building2 size={20} />
          </div>
          <h1 ref={heading} tabIndex={-1} className="text-[17px] font-semibold m-0 mb-1.5" style={{ outline: "none" }}>
            Join {preview.org_name}?
          </h1>
          <p className="text-[13px] m-0 mb-6 leading-relaxed" style={{ color: "var(--orchestr-ink-muted)" }}>
            You&apos;ve been invited to join <span style={{ color: "var(--orchestr-ink)" }}>{preview.org_name}</span> as{" "}
            <span className="capitalize" style={{ color: "var(--orchestr-ink)" }}>
              {preview.role}
            </span>
            . You&apos;ll switch to this organization&apos;s workspace — you can leave any time.
          </p>
          <div className="flex items-center justify-center gap-2">
            <Button variant="ghost" onClick={() => router.push("/")} disabled={joining} focusableWhenDisabled>
              Not now
            </Button>
            <Button variant="ai" onClick={join} pending={joining}>
              {joining ? "Joining..." : `Join ${preview.org_name}`}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col items-center gap-4">
          <SaratiLoader size={48} />
          <p className="text-sm m-0" style={{ color: "var(--orchestr-ink-muted)" }}>
            Loading invitation...
          </p>
        </div>
      )}
    </div>
  );
}
