"use client";

import { useCallback, useEffect, useState } from "react";

const said = (e: unknown, otherwise: string): string => (e instanceof Error ? e.message : otherwise);

/** A switch the service keeps: `load` reads it, with what is kept beside it, and `save` moves it, answering with what changed; `load` is held stable by the caller. A press shows at once, and goes back with why in `failed` when it couldn't be saved. */
export function useKeptSwitch<T extends { on: boolean }>(load: () => Promise<T>, save: (on: boolean) => Promise<Pick<T, "on"> & Partial<T>>) {
  const [kept, setKept] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [wanted, setWanted] = useState<boolean | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  const read = useCallback(async () => {
    try {
      setKept(await load());
      setError(null);
    } catch (e) {
      setError(said(e, "Couldn't load this setting"));
    }
  }, [load]);

  useEffect(() => {
    // Mount data-fetch: read() setStates only after its await, so it is a real effect.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void read();
  }, [read]);

  const turn = async (on: boolean) => {
    setWanted(on);
    setFailed(null);
    try {
      const saved = await save(on);
      setKept((before) => before && { ...before, ...saved });
    } catch (e) {
      setFailed(said(e, "Try again."));
    } finally {
      setWanted(null);
    }
  };

  return { kept, on: wanted ?? kept?.on ?? false, saving: wanted !== null, error, read, failed, turn };
}
