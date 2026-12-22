"use client";

import { useEffect, useState } from "react";
import * as api from "@/api/client";

/** What sign-in the service offers; `status` stays null until the answer lands. */
export interface LocalAuthGateState {
  status: api.LocalAuthStatus | null;
  /** Set when the service couldn't be asked — the caller decides what to fall back to. */
  error: Error | null;
}

/** Ask the service which sign-in it offers — password, single sign-on, first-run setup — once per mount, and again on `retry`. */
export function useLocalAuthStatus(): LocalAuthGateState & { retry: () => void } {
  const [state, setState] = useState<LocalAuthGateState>({ status: null, error: null });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    api
      .getLocalAuthStatus()
      .then((status) => alive && setState({ status, error: null }))
      .catch((e: unknown) =>
        alive &&
        setState({
          status: null,
          error: e instanceof Error ? e : new Error("Couldn't reach the Sarati server."),
        }),
      );
    return () => {
      alive = false;
    };
  }, [attempt]);

  const retry = () => {
    setState({ status: null, error: null });
    setAttempt((n) => n + 1);
  };
  return { ...state, retry };
}
