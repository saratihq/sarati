import { NextResponse, type NextRequest } from "next/server";
import { LOCAL_SESSION_COOKIE } from "@/lib/localSession";
import { sameOriginPath } from "@/lib/returnTo";

const PUBLIC_PATHS = new Set([
  "/login",
  "/signup",
  "/forgot-password",
  "/auth/oidc/callback",
  "/auth/google/callback",
  "/auth/github/callback",
  "/integrations/callback",
  "/account-deleted",
  "/api/health", // the container's HEALTHCHECK: a redirect here marks it unhealthy
]);

// An invitee may have no account yet, so the join page serves them the registration form.
const PUBLIC_PREFIXES = ["/join"];

function wellFormed(pathname: string): boolean {
  try {
    decodeURIComponent(pathname);
    return true;
  } catch {
    return false;
  }
}

// Matched as Next matches routes, case and all; anything else, a malformed path included, is gated.
function isPublic(pathname: string): boolean {
  if (!wellFormed(pathname)) return false;
  return (
    PUBLIC_PATHS.has(pathname) ||
    PUBLIC_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))
  );
}

function toLogin(request: NextRequest) {
  const loginUrl = new URL("/login", request.url);
  const returnTo = sameOriginPath(request.nextUrl.pathname + request.nextUrl.search, request.nextUrl.origin);
  if (returnTo && returnTo !== "/") loginUrl.searchParams.set("redirect_url", returnTo);
  return NextResponse.redirect(loginUrl);
}

// A UX gate only — presence, never validity: the service verifies the token on every call.
const hasSession = (request: NextRequest) => Boolean(request.cookies.get(LOCAL_SESSION_COOKIE)?.value);

/** Sends a signed-out visitor to /login, carrying where they were going, unless the path is public. */
export function proxy(request: NextRequest) {
  if (isPublic(request.nextUrl.pathname) || hasSession(request)) return;
  return toLogin(request);
}

export const config = {
  matcher: [
    // Skip Next.js internals, /fonts (cached immutable, so never a redirect) and all static files, unless found in search params
    "/((?!_next|fonts(?:/|$)|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    // Always run for API routes
    "/(api|trpc)(.*)",
  ],
};
