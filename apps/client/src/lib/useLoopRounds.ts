import { useEffect, useState } from "react";
import * as api from "@/api/client";

/** The most rounds one call may ask a word for. */
const MOST_ASKED = 100;
const TRIES = 3;
const RETRY_MS = 3000;

/** What is known of a loop's rounds. */
export interface KnownRounds {
  /** How many it has: undefined until it is asked, null where nobody knows. */
  total: number | null | undefined;
  /** What each round worked on, null where there is no word for it. */
  words: ReadonlyMap<number, string | null>;
}

const NOTHING: KnownRounds = { total: undefined, words: new Map() };

/** How many rounds a loop of a run has, and a word for each of `shown`, asked once for each. */
export function useLoopRounds(runId: string, loop: string, shown: readonly number[]): KnownRounds {
  const [known, setKnown] = useState(NOTHING);
  const [tries, setTries] = useState(0);
  const missing = shown.filter((round) => !known.words.has(round)).slice(0, MOST_ASKED);
  // Where nobody knows the list, no round of it has a word.
  const asks = known.total === undefined || (known.total !== null && missing.length > 0);
  const wanted = missing.join();

  useEffect(() => {
    if (!asks) return;
    let left = false;
    let again: ReturnType<typeof setTimeout> | undefined;
    const rounds = wanted === "" ? [] : wanted.split(",").map(Number);
    const tell = ({ rounds: total, words }: api.LoopRounds) => {
      if (left) return;
      setTries(0);
      setKnown((before) => ({
        total: total ?? before.total ?? null,
        words: new Map([...before.words, ...rounds.map((round) => [round, words[round] ?? null] as const)]),
      }));
    };
    api.getLoopRounds(runId, loop, { rounds }).then(tell, () => {
      if (left) return;
      if (tries + 1 >= TRIES) tell({ rounds: null, words: {} });
      else again = setTimeout(() => setTries(tries + 1), RETRY_MS);
    });
    return () => {
      left = true;
      clearTimeout(again);
    };
  }, [asks, runId, loop, wanted, tries]);

  return known;
}

const TYPING_PAUSE_MS = 300;

/** The rounds of a loop whose word holds `text`, looked for once the typing pauses; `rounds` is null until they are there. */
export function useFoundRounds(
  runId: string,
  loop: string,
  text: string,
): { rounds: readonly number[] | null; failed: boolean; retry: () => void } {
  const [answer, setAnswer] = useState<{ text: string; rounds: readonly number[] | null } | null>(null);
  const [turn, setTurn] = useState(0);

  useEffect(() => {
    if (!text) return;
    let left = false;
    const look = setTimeout(() => {
      api.getLoopRounds(runId, loop, { text }).then(
        ({ found }) => !left && setAnswer({ text, rounds: found ?? [] }),
        () => !left && setAnswer({ text, rounds: null }),
      );
    }, TYPING_PAUSE_MS);
    return () => {
      left = true;
      clearTimeout(look);
    };
  }, [runId, loop, text, turn]);

  const now = answer?.text === text ? answer : null;
  return {
    rounds: now?.rounds ?? null,
    failed: now?.rounds === null,
    retry: () => {
      setAnswer(null);
      setTurn(turn + 1);
    },
  };
}
