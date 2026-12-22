// The step picker's as-you-type search. The service's catalog search matches whole words only, so it can't follow a half-typed one.

interface Step {
  name: string;
  type: string;
  category: string;
  description: string;
  rail?: string;
}

/** A catalog step with its words ready to search. */
export interface IndexedStep<T extends Step> {
  step: T;
  app: string[];
  name: string[];
  type: string[];
  text: string;
}

const singular = (word: string) => (word.length > 3 && /[^su]s$/.test(word) ? word.slice(0, -1) : word);

function wordsOf(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map(singular);
}

/** Prepares `steps` for {@link searchSteps}, once per catalog. */
export function indexSteps<T extends Step>(steps: readonly T[]): IndexedStep<T>[] {
  return steps.map((step) => {
    const app = wordsOf(step.category);
    const name = wordsOf(step.name);
    const type = wordsOf(step.type);
    return { step, app, name, type, text: [...app, ...name, ...type, ...wordsOf(step.description)].join(" ") };
  });
}

function wordScore({ app, name, type }: IndexedStep<Step>, word: string): number {
  const shown = [...name, ...app];
  if (shown.includes(word)) return 3;
  if (shown.some((w) => w.startsWith(word))) return 2;
  return type.some((w) => w.startsWith(word)) ? 1 : 0;
}

/** The steps holding every word of `query`: those of an app it names first, then the closest match, then our own actions before Composio's. */
export function searchSteps<T extends Step>(index: readonly IndexedStep<T>[], query: string): T[] {
  const words = wordsOf(query);
  if (words.length === 0) return index.map(({ step }) => step);
  return index
    .filter(({ text }) => words.every((word) => text.includes(word)))
    .map((indexed) => ({
      step: indexed.step,
      rank: [
        indexed.app.length > 0 && indexed.app.every((word) => words.includes(word)) ? 0 : 1,
        -words.reduce((sum, word) => sum + wordScore(indexed, word), 0),
        indexed.step.rail === "composio" ? 1 : 0,
        indexed.name.length,
      ],
    }))
    .sort((a, b) => a.rank.map((r, i) => r - b.rank[i]!).find((d) => d !== 0) ?? 0)
    .map(({ step }) => step);
}
