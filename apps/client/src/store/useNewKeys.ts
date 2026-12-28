"use client";

import { useEffect } from "react";
import { create } from "zustand";
import type { RefusedKey } from "@/api/client";

/** connection id → which of its keys is the newest, for each one replaced on this page. */
export const useNewKeys = create<Record<string, number>>(() => ({}));

/** Tell every place on the page that a connection has a new key, whichever of them it was replaced from. */
export function announceNewKey(connectionId: string, revision: number): void {
  useNewKeys.setState({ [connectionId]: revision });
}

/** Call `listener` whenever {@link announceNewKey} is called; answers how to stop. */
export function onNewKey(listener: () => void): () => void {
  return useNewKeys.subscribe(listener);
}

/** Run `reload` whenever a key was replaced, for what is read from the service and may have been wrong because of the old one. */
export function useNewKey(reload: () => unknown): void {
  useEffect(() => onNewKey(() => void reload()), [reload]);
}

/** A refusal as it stands now: over, once the key it is about was replaced here, however long ago it was read. */
export function useRefusalNow(refused: RefusedKey): RefusedKey;
export function useRefusalNow(refused: RefusedKey | null): RefusedKey | null;
export function useRefusalNow(refused: RefusedKey | null): RefusedKey | null {
  const newest = useNewKeys((keys) => (refused ? keys[refused.connection_id] : undefined));
  const over = newest !== undefined && refused?.key_revision !== undefined && refused.key_revision < newest;
  return over ? { ...refused, account: null, replaced: true } : refused;
}
