"use client";

import * as api from "@/api/client";
import { describeAccount } from "@/lib/connections";
import { openSignInWindow } from "@/lib/signInWindow";

// The hosted-OAuth connect dance behind every Connect button: open the popup synchronously (blockers
// only trust the click's own task), start the link, then poll the connection's status to a verdict.

export type ConnectOutcome =
  | { ok: true; connectionId: string }
  | {
      ok: false;
      reason: "blocked" | "start-failed" | "failed" | "cancelled" | "superseded" | "timeout" | "lost";
      message?: string;
    };

const POLL_MS = 2_000;
const TIMEOUT_MS = 3 * 60 * 1_000;
// The popup often closes as the provider redirects back — let the callback land before calling it cancelled.
const CLOSED_GRACE_POLLS = 3;
// Tolerate transient poll failures; give up only on repeated consecutive ones.
const MAX_CONSECUTIVE_POLL_ERRORS = 5;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// An unfinished link leaves a pending row the connections list can't tell from a live one, so
// auto-attach could grab a dead account. Re-check status first — a last-moment sign-in counts.
async function endLink(
  connectionId: string,
  reason: "failed" | "cancelled" | "superseded" | "timeout",
): Promise<ConnectOutcome> {
  try {
    const { status } = await api.getConnectionStatus(connectionId);
    if (status === "active") return { ok: true, connectionId };
    await api.deleteConnection(connectionId);
  } catch {
    // Best-effort — worst case an inert row stays listed.
  }
  return { ok: false, reason };
}

/** Hosted-OAuth connect; resolves (never rejects) with an outcome. Must be called inside a click gesture. */
async function connectManagedApp(appSlug: string): Promise<ConnectOutcome> {
  // Open first, navigate later — window.open after an await gets blocked.
  const popup = openSignInWindow();
  if (!popup) {
    return { ok: false, reason: "blocked" };
  }
  const taken = new Promise((resolve) => popup.taken.addEventListener("abort", resolve, { once: true }));

  let link: { connection_id: string; redirect_url: string };
  try {
    link = await api.createManagedLink(appSlug);
  } catch (e) {
    popup.close();
    return { ok: false, reason: "start-failed", message: e instanceof Error ? e.message : undefined };
  }

  popup.go(link.redirect_url);

  const deadline = Date.now() + TIMEOUT_MS;
  let pollErrors = 0;
  let closedPolls = 0;
  for (;;) {
    await Promise.race([sleep(POLL_MS), taken]);
    let status: api.ConnectionLinkStatus | null = null;
    try {
      status = (await api.getConnectionStatus(link.connection_id)).status;
      pollErrors = 0;
    } catch (e) {
      pollErrors += 1;
      if (pollErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
        return { ok: false, reason: "lost", message: e instanceof Error ? e.message : undefined };
      }
    }
    if (status === "active") {
      popup.close();
      return { ok: true, connectionId: link.connection_id };
    }
    if (status === "failed") {
      popup.close();
      return await endLink(link.connection_id, "failed");
    }
    if (popup.taken.aborted) {
      return await endLink(link.connection_id, "superseded");
    }
    if (popup.closed) {
      closedPolls += 1;
      if (closedPolls > CLOSED_GRACE_POLLS) {
        return await endLink(link.connection_id, "cancelled");
      }
    }
    if (Date.now() > deadline) {
      popup.close();
      return await endLink(link.connection_id, "timeout");
    }
  }
}

/** connectManagedApp + the ONE set of outcome toasts; returns the connection id, or null (already toasted). */
export async function connectAppWithFeedback(app: string, appName: string): Promise<string | null> {
  const { toast } = await import("@/lib/toast");
  toast.settled(app);
  const outcome = await connectManagedApp(app);
  if (outcome.ok) {
    // Say WHICH account was just linked: a connection authorized against the wrong workspace is
    // healthy in every other respect, and this is the moment that mistake is cheapest to catch.
    // The service asked the provider as the connection went live, so this reads that answer.
    const named = await api.connectionAccount(outcome.connectionId).catch(() => null);
    toast.success(
      `Connected ${appName}`,
      named?.account ? `Authorized against ${describeAccount(named.account)}.` : undefined,
    );
    return outcome.connectionId;
  }
  switch (outcome.reason) {
    case "blocked":
      toast.about(app, "error", "Sign-in popup was blocked", "Allow popups for this site, then try Connect again.");
      break;
    case "start-failed":
      toast.about(app, "error", `Couldn't start connecting ${appName}`, outcome.message);
      break;
    case "failed":
      toast.about(app, "error", `${appName} didn't connect`, "The sign-in didn't complete. Try again.");
      break;
    case "cancelled":
      toast.info("Sign-in window closed", `No ${appName} connection was added.`);
      break;
    case "superseded":
      toast.info(`${appName} sign-in stopped`, `Another sign-in took over its window. No ${appName} connection was added.`);
      break;
    case "timeout":
      toast.about(app, "error", `${appName} sign-in timed out`, "The sign-in window sat open for over 3 minutes. Try again.");
      break;
    case "lost":
      toast.about(app, "error", `Lost track of the ${appName} sign-in`, outcome.message ?? "Check your connection and try again.");
      break;
  }
  return null;
}
