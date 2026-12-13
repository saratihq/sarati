"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTheme } from "next-themes";
import { Loader2 } from "lucide-react";
import type { LocalAuthStatus } from "@/api/client";

/** What a check is solved for, as the service holds each token to: a sign-up by password or provider, or a reset request. */
export type BotCheckAction = "sign_up" | "password_reset";

/** The check a form renders: whether it needs one, the token it holds once passed, whether it couldn't finish, and how to ask for a new one after a token is spent. */
export interface BotCheckHandle {
  required: boolean;
  token: string | null;
  failed: boolean;
  renew: () => void;
}

/** The check a provider button runs as it is pressed: Turnstile shows itself in `slot` only when it needs the person. */
export interface ClickCheck {
  /** A fresh token, or null where none came: no check here, or one that couldn't finish. */
  run: () => Promise<string | null>;
  slot: ReactNode;
  /** Whether the check is waiting for the person to answer it. */
  asking: boolean;
}

type WidgetSize = "flexible" | "compact";

interface TurnstileOptions {
  sitekey: string;
  action: string;
  theme: "light" | "dark" | "auto";
  size: WidgetSize;
  appearance: "always" | "interaction-only";
  retry: "never";
  "refresh-expired": "auto" | "never";
  "response-field": false;
  callback: (token: string) => void;
  "error-callback": () => void;
  "expired-callback"?: () => void;
  "timeout-callback"?: () => void;
  "unsupported-callback"?: () => void;
  "before-interactive-callback"?: () => void;
  "after-interactive-callback"?: () => void;
}

interface Turnstile {
  render: (container: HTMLElement, options: TurnstileOptions) => string | undefined;
  remove: (widgetId: string) => void;
}

declare global {
  interface Window {
    turnstile?: Turnstile;
  }
}

// Cloudflare asks that api.js be loaded from its own origin, never proxied or cached.
const SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
// Turnstile's flexible widget needs 300px and is 65px tall; a narrower column takes its compact one, 150 by 140.
const FLEXIBLE_MIN_WIDTH = 300;
const WIDGET_HEIGHT: Record<WidgetSize, number> = { flexible: 65, compact: 140 };
const SCRIPT_DEADLINE_MS = 8_000;
// A check that needs no answer from the person passes in a few seconds; past this, the sign-in goes on without a token.
const PASSIVE_DEADLINE_MS = 15_000;

let loading: Promise<Turnstile> | null = null;

/** Cloudflare's widget script, loaded once; a failed load is forgotten, so trying again loads it afresh. */
function loadTurnstile(): Promise<Turnstile> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  loading ??= new Promise<Turnstile>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = SCRIPT_SRC;
    script.async = true;
    script.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error("no turnstile")));
    script.onerror = () => {
      script.remove();
      loading = null;
      reject(new Error("turnstile did not load"));
    };
    document.head.appendChild(script);
  });
  return loading;
}

/** The widget script, or null when it hasn't loaded within `ms`. */
function turnstileWithin(ms: number): Promise<Turnstile | null> {
  return new Promise((resolve) => {
    const late = window.setTimeout(() => resolve(null), ms);
    void loadTurnstile()
      .then(
        (turnstile) => resolve(turnstile),
        () => resolve(null),
      )
      .finally(() => window.clearTimeout(late));
  });
}

function useThemeName(): TurnstileOptions["theme"] {
  const { resolvedTheme } = useTheme();
  return resolvedTheme === "dark" || resolvedTheme === "light" ? resolvedTheme : "auto";
}

/** The widget size that fits the column the returned ref's element spans, from whenever it mounts and as it resizes; null until then. */
function useWidgetSize(): [WidgetSize | null, (element: HTMLElement | null) => void] {
  const [box, setBox] = useState<HTMLElement | null>(null);
  const [size, setSize] = useState<WidgetSize | null>(null);
  useLayoutEffect(() => {
    if (!box) return;
    const measure = () => setSize(box.clientWidth >= FLEXIBLE_MIN_WIDTH ? "flexible" : "compact");
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, [box]);
  return [size, setBox];
}

/** The bot check `status` asks for, solved for `action`: `widget` is what to render, null where the instance has none. */
export function useBotCheck(
  status: Pick<LocalAuthStatus, "bot_check"> | null | undefined,
  action: BotCheckAction,
): BotCheckHandle & { widget: ReactNode } {
  const siteKey = status?.bot_check?.site_key ?? null;
  const [token, setToken] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [round, setRound] = useState(0);
  const renew = useCallback(() => {
    setToken(null);
    setFailed(false);
    setRound((n) => n + 1);
  }, []);

  // A page restored by Back holds a token its sign-up already spent.
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => e.persisted && renew();
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, [renew]);

  return {
    required: siteKey !== null,
    token,
    failed,
    renew,
    widget: siteKey ? (
      <BotCheckWidget key={round} siteKey={siteKey} action={action} onToken={setToken} onFailed={setFailed} />
    ) : null,
  };
}

function BotCheckWidget({
  siteKey,
  action,
  onToken,
  onFailed,
}: {
  siteKey: string;
  action: BotCheckAction;
  onToken: (token: string | null) => void;
  onFailed: (failed: boolean) => void;
}) {
  const slot = useRef<HTMLDivElement>(null);
  const [size, box] = useWidgetSize();
  const [phase, setPhase] = useState<"loading" | "ready" | "failed">("loading");
  const [attempt, setAttempt] = useState(0);
  const theme = useThemeName();

  useEffect(() => onFailed(phase === "failed"), [phase, onFailed]);

  useEffect(() => {
    if (!size) return;
    let widgetId: string | undefined;
    let gone = false;
    loadTurnstile().then(
      (turnstile) => {
        if (gone || !slot.current) return;
        widgetId = turnstile.render(slot.current, {
          sitekey: siteKey,
          action,
          theme,
          size,
          appearance: "always",
          retry: "never",
          "refresh-expired": "auto",
          "response-field": false,
          callback: (token) => {
            setPhase("ready");
            onToken(token);
          },
          "expired-callback": () => onToken(null),
          "timeout-callback": () => onToken(null),
          "error-callback": () => {
            onToken(null);
            setPhase("failed");
          },
        });
        setPhase("ready");
      },
      () => !gone && setPhase("failed"),
    );
    return () => {
      gone = true;
      onToken(null);
      if (widgetId !== undefined) window.turnstile?.remove(widgetId);
    };
  }, [siteKey, action, theme, size, attempt, onToken]);

  return (
    <div ref={box} className="relative flex w-full justify-center" style={{ height: WIDGET_HEIGHT[size ?? "flexible"] }}>
      <div ref={slot} className={size === "compact" ? undefined : "w-full"} hidden={phase === "failed"} />
      {phase === "loading" && (
        <div
          className="absolute inset-0 flex items-center justify-center gap-2 rounded-lg px-3 text-center text-xs"
          style={{ background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink-muted)" }}
          role="status"
        >
          <Loader2 size={14} className="animate-spin shrink-0" aria-hidden />
          Loading a quick check that you&apos;re a person...
        </div>
      )}
      {phase === "failed" && (
        <div
          className="absolute inset-0 flex flex-col items-center justify-center gap-1 rounded-lg px-3 text-center text-xs"
          style={{ background: "var(--orchestr-danger-tint)", color: "var(--orchestr-ink-muted)" }}
          role="alert"
        >
          <span>The check that you&apos;re a person couldn&apos;t finish.</span>
          <button
            type="button"
            onClick={() => {
              setPhase("loading");
              setAttempt((n) => n + 1);
            }}
            className="font-medium underline underline-offset-2"
            style={{ color: "var(--orchestr-ink)" }}
          >
            Try again
          </button>
        </div>
      )}
    </div>
  );
}

/** The check a provider sign-in that could make an account passes, solved for `action` as its button is pressed: invisible unless Turnstile needs the person, and null where the instance has none. */
export function useClickCheck(status: Pick<LocalAuthStatus, "bot_check"> | null | undefined, action: BotCheckAction): ClickCheck {
  const siteKey = status?.bot_check?.site_key ?? null;
  const slot = useRef<HTMLDivElement>(null);
  const [size, box] = useWidgetSize();
  const theme = useThemeName();
  const [asking, setAsking] = useState(false);
  const widgetId = useRef<string | undefined>(undefined);

  const clear = useCallback(() => {
    if (widgetId.current !== undefined) window.turnstile?.remove(widgetId.current);
    widgetId.current = undefined;
    setAsking(false);
  }, []);
  useEffect(() => clear, [clear]);

  const run = useCallback(async (): Promise<string | null> => {
    if (!siteKey) return null;
    clear();
    const turnstile = await turnstileWithin(SCRIPT_DEADLINE_MS);
    const container = slot.current;
    if (!turnstile || !container) return null;
    return new Promise<string | null>((resolve) => {
      let settled = false;
      const settle = (token: string | null) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(passive);
        setAsking(false);
        resolve(token);
      };
      const passive = window.setTimeout(() => settle(null), PASSIVE_DEADLINE_MS);
      widgetId.current = turnstile.render(container, {
        sitekey: siteKey,
        action,
        theme,
        size: size ?? "flexible",
        appearance: "interaction-only",
        retry: "never",
        "refresh-expired": "never",
        "response-field": false,
        callback: (token) => settle(token),
        "error-callback": () => settle(null),
        "timeout-callback": () => settle(null),
        "unsupported-callback": () => settle(null),
        "before-interactive-callback": () => {
          window.clearTimeout(passive);
          setAsking(true);
        },
        "after-interactive-callback": () => setAsking(false),
      });
    });
  }, [siteKey, action, theme, size, clear]);

  return {
    run,
    asking,
    slot: siteKey ? (
      <div ref={box} className="flex w-full justify-center">
        <div ref={slot} className={size === "compact" ? undefined : "w-full"} />
      </div>
    ) : null,
  };
}

/** Where a click check shows itself, with a line asking the person to answer it while Turnstile needs them. */
export function ClickCheckSlot({ check }: { check: ClickCheck }) {
  if (!check.slot) return null;
  return (
    <div className={check.asking ? "mt-2.5 flex flex-col gap-1.5" : undefined}>
      {check.slot}
      {check.asking && (
        <p className="text-[11px] m-0 text-center" role="status" style={{ color: "var(--orchestr-ink-subtle)" }}>
          Confirm you&apos;re a person to continue.
        </p>
      )}
    </div>
  );
}
