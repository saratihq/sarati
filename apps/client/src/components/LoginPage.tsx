"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useSignIn } from "@clerk/nextjs";
import { Button } from "@/components/ui/button";
import { clerkErrorMessage } from "@/lib/clerkErrors";
import { safeReturnTo } from "@/lib/returnTo";
import { useDocumentTitle } from "@/lib/useDocumentTitle";
import { useRedirectIfSignedIn } from "@/lib/useRedirectIfSignedIn";
import { GithubMark, GoogleMark } from "@/components/ProviderMarks";
import { SaratiSquircle } from "@/components/SaratiLogo";

type OAuthStrategy = "oauth_google" | "oauth_github";

const INPUT_STYLE = {
  background: "var(--orchestr-accent-tint)",
  border: "1px solid var(--orchestr-line)",
  color: "var(--orchestr-ink)",
} as const;

export default function LoginPage() {
  useDocumentTitle("Sign in");
  const redirectingToApp = useRedirectIfSignedIn();
  const router = useRouter();
  const { isLoaded, signIn, setActive } = useSignIn();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isLoaded) return;
    if (!email.trim() || !password) {
      setError("Email and password are required");
      return;
    }
    setError(null);
    setLoading(true);
    try {
      const result = await signIn.create({ identifier: email, password });
      if (result.status === "complete") {
        await setActive({ session: result.createdSessionId });
        // Honor the middleware's redirect_url (deep links like /join/{token}).
        router.push(safeReturnTo());
      } else {
        // Sign-in is single-factor here, so a multi-step status means
        // verification we don't handle — point at the recoverable path.
        setError("This account needs extra verification we don't support here. Try resetting your password, or contact support.");
      }
    } catch (err) {
      setError(clerkErrorMessage(err, "Sign in failed"));
    } finally {
      setLoading(false);
    }
  };

  const handleOAuth = async (strategy: OAuthStrategy) => {
    if (!isLoaded) return;
    setError(null);
    try {
      await signIn.authenticateWithRedirect({
        strategy,
        redirectUrl: "/sso-callback",
        redirectUrlComplete: safeReturnTo(),
      });
    } catch (err) {
      setError(clerkErrorMessage(err, "Sign in failed"));
    }
  };

  // Already authenticated: the redirect is in flight — don't flash the form.
  if (redirectingToApp) return null;

  return (
    <div
      className="min-h-screen flex items-center justify-center px-4"
      style={{ background: "var(--orchestr-surface)" }}
    >
      <div
        className="w-full max-w-[380px] rounded-lg p-8"
        style={{
          background: "var(--orchestr-surface-raised)",
          border: "1px solid var(--orchestr-line)",
        }}
      >
        <div className="mb-8 text-center">
          <div className="flex items-center justify-center mb-4">
            <SaratiSquircle size={48} />
          </div>
          <h1 className="text-xl font-semibold mb-1" style={{ color: "var(--orchestr-ink)" }}>
            Welcome back
          </h1>
          <p className="text-sm" style={{ color: "var(--orchestr-ink-muted)" }}>
            Sign in to your version-controlled automations
          </p>
        </div>

        <div className="flex flex-col gap-2 mb-5">
          <Button type="button" variant="secondary" onClick={() => handleOAuth("oauth_google")} className="w-full">
            <GoogleMark className="size-4" /> Continue with Google
          </Button>
          <Button type="button" variant="secondary" onClick={() => handleOAuth("oauth_github")} className="w-full">
            <GithubMark className="size-4" /> Continue with GitHub
          </Button>
        </div>

        <div className="flex items-center gap-3 mb-5">
          <div className="flex-1 h-px" style={{ background: "var(--orchestr-line)" }} />
          <span className="text-[11px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
            or
          </span>
          <div className="flex-1 h-px" style={{ background: "var(--orchestr-line)" }} />
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <div>
            <label className="block text-xs mb-1.5 font-medium" style={{ color: "var(--orchestr-ink-muted)" }}>
              Email
            </label>
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              className="w-full py-2.5 px-3 rounded-lg text-sm outline-none"
              style={INPUT_STYLE}
              placeholder="you@example.com"
            />
          </div>
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="block text-xs font-medium" style={{ color: "var(--orchestr-ink-muted)" }}>
                Password
              </label>
              <Link
                href="/forgot-password"
                className="text-xs hover:underline"
                style={{ color: "var(--orchestr-ink-subtle)" }}
              >
                Forgot password?
              </Link>
            </div>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              className="w-full py-2.5 px-3 rounded-lg text-sm outline-none"
              style={INPUT_STYLE}
              placeholder="Enter your password"
            />
          </div>

          {error && (
            <p className="text-xs" style={{ color: "var(--orchestr-danger)" }}>
              {error}
            </p>
          )}

          <Button type="submit" disabled={!isLoaded || loading || !email.trim() || !password} className="w-full">
            {loading ? "Signing in..." : "Sign in"}
          </Button>
        </form>

        <p className="text-center text-xs mt-6" style={{ color: "var(--orchestr-ink-subtle)" }}>
          Don't have an account?{" "}
          <Link href="/signup" className="hover:underline" style={{ color: "var(--orchestr-ink)" }}>
            Sign up
          </Link>
        </p>
      </div>
    </div>
  );
}
