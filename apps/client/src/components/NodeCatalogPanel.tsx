"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Search, X } from "lucide-react";
import * as api from "@/api/client";
import type { NodeTypeEntry } from "@/api/client";
import { withoutAddresses } from "@/lib/withoutAddresses";
import { SaratiLoader } from "./SaratiLogo";
import SupportBadge from "./SupportBadge";
import { RetryRegion } from "./ui/retry-region";

// One fetch per session — the built-in catalog (~1k actions) is static.
let catalogCache: NodeTypeEntry[] | null = null;
// Shared in-flight fetch — concurrent lookups must not each fire their own
// full-catalog request.
let catalogInFlight: Promise<NodeTypeEntry[]> | null = null;

/** The whole catalog, asked for once; null where that failed, so the next call asks again. */
export async function catalogEntries(): Promise<NodeTypeEntry[] | null> {
  if (!catalogCache) {
    catalogInFlight ??= api.listNodeTypes("orchestr").then((res) => res.node_types);
    try {
      catalogCache = await catalogInFlight;
    } catch {
      return null;
    } finally {
      // A failed fetch must not poison later lookups — next call retries.
      catalogInFlight = null;
    }
  }
  return catalogCache;
}

/** Cached lookup for the inspector (schema by node_type). */
export async function catalogEntryFor(nodeType: string): Promise<NodeTypeEntry | null> {
  return (await catalogEntries())?.find((e) => e.type === nodeType) ?? null;
}

interface FoundStep {
  entry: NodeTypeEntry;
  description: string;
  /** Its name and app, in small letters. */
  named: string;
}

const SHOWN = 50;
// How far a word of the search is from the step's name; one only in the description outweighs any in the name.
const [STARTS_A_WORD, IN_A_WORD, IN_THE_DESCRIPTION] = [0, 1, 100];

/** The steps that have every word of `search`, in any order: those with the words in their name or app first. */
function stepsFound(steps: FoundStep[], search: string): FoundStep[] {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return steps.slice(0, SHOWN);
  return steps
    .filter(({ named, description }) => words.every((word) => named.includes(word) || description.toLowerCase().includes(word)))
    .map((step) => {
      const distance = (word: string) =>
        ` ${step.named}`.includes(` ${word}`) ? STARTS_A_WORD : step.named.includes(word) ? IN_A_WORD : IN_THE_DESCRIPTION;
      return { step, away: words.reduce((sum, word) => sum + distance(word), 0) };
    })
    .sort((a, b) => a.away - b.away)
    .slice(0, SHOWN)
    .map(({ step }) => step);
}

/** The build palette — search the action catalog and add steps; stays open across adds. */
export default function NodeCatalogPanel({
  onAdd,
  onClose,
}: {
  onAdd: (entry: NodeTypeEntry) => void;
  onClose: () => void;
}) {
  const [entries, setEntries] = useState<NodeTypeEntry[] | null>(catalogCache);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");

  const alive = useRef(true);
  useEffect(() => () => void (alive.current = false), []);

  const load = useCallback(async () => {
    try {
      const res = await api.listNodeTypes("orchestr");
      catalogCache = res.node_types;
      if (!alive.current) return;
      setEntries(res.node_types);
      setError(null);
    } catch (e) {
      if (alive.current) setError(e instanceof Error ? e.message : "Failed to load the step catalog");
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load() sets state only once it answers
    if (!catalogCache) void load();
  }, [load]);

  const steps = useMemo(
    () =>
      (entries ?? []).map((entry) => ({
        entry,
        description: withoutAddresses(entry.description ?? ""),
        named: `${entry.name} ${entry.category}`.toLowerCase(),
      })),
    [entries],
  );
  const filtered = useMemo(() => stepsFound(steps, q), [steps, q]);

  return (
    <div
      className="w-[300px] shrink-0 rounded-xl flex flex-col min-h-0"
      style={{ background: "var(--orchestr-surface-card)", border: "1px solid var(--orchestr-line)" }}
    >
      <div className="flex items-center gap-2 px-3.5 pt-3 pb-2">
        <span className="text-[12px] font-semibold flex-1" style={{ color: "var(--orchestr-ink)" }}>
          Add a step
        </span>
        <button
          onClick={onClose}
          aria-label="Close catalog"
          className="bg-transparent border-none p-0 cursor-pointer"
          style={{ color: "var(--orchestr-ink-subtle)" }}
        >
          <X size={14} />
        </button>
      </div>
      <div className="px-3.5 pb-2">
        <div
          className="flex items-center gap-2 h-8 px-2.5 rounded-lg"
          style={{ background: "var(--orchestr-field)", border: "1px solid var(--orchestr-line)" }}
        >
          <Search size={12} style={{ color: "var(--orchestr-ink-subtle)" }} />
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search apps and actions…"
            aria-label="Search the step catalog"
            className="flex-1 bg-transparent border-none outline-none text-[12px]"
            style={{ color: "var(--orchestr-ink)" }}
          />
        </div>
      </div>
      <RetryRegion error={error} onRetry={load} className="flex-1 overflow-y-auto px-2 pt-1 pb-2 min-h-0">
        {entries === null ? (
          <div className="flex justify-center py-8">
            <SaratiLoader size={24} />
          </div>
        ) : filtered.length === 0 ? (
          <div className="text-[12px] px-2 py-4" style={{ color: "var(--orchestr-ink-muted)" }}>
            No matching steps.
          </div>
        ) : (
          filtered.map(({ entry: e, description }) => (
            <button
              key={e.type}
              onClick={() => onAdd(e)}
              // Instant tiers show no badge, but the reason stays as the row tooltip.
              title={e.support?.reason}
              className="w-full text-left rounded-lg px-2.5 py-2 cursor-pointer bg-transparent hover:bg-[rgba(255,255,255,0.04)] border-none block"
            >
              <div className="flex items-center gap-2">
                <span className="text-[12px] font-medium truncate" style={{ color: "var(--orchestr-ink)" }}>
                  {e.name}
                </span>
                <span
                  className="text-[9px] py-[1px] px-1.5 rounded font-semibold uppercase shrink-0"
                  style={{ background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink-muted)" }}
                >
                  {e.category}
                </span>
                <SupportBadge support={e.support} />
              </div>
              {description && (
                <div className="text-[11px] mt-0.5 truncate" style={{ color: "var(--orchestr-ink-subtle)" }}>
                  {description}
                </div>
              )}
            </button>
          ))
        )}
      </RetryRegion>
    </div>
  );
}
