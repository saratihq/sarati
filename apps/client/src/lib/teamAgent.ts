/** One thing a person may let their agent do in a shared workspace, ticked on the approve page. */
export type TeamTick = "propose" | "accounts" | "run";

interface TickWords {
  title: string;
  line: string;
  /** The names of it the service stores, the first telling it apart in a list. */
  scopes: readonly [string, ...string[]];
}

/** What each tick says and lets an agent do, in the page's order. */
export const TEAM_TICKS: Record<TeamTick, TickWords> = {
  propose: {
    title: "Propose changes",
    line: "Read and create workflows, change them on a branch, and test them with dry runs. Only a person can merge or publish.",
    scopes: ["workflow:propose", "workflow:view", "run:preview"],
  },
  accounts: {
    title: "Use my accounts in dry runs",
    line: "It can then read what’s in them, your mail included. Without this, a dry run skips the steps that need an account.",
    scopes: ["connection:use", "connection:list"],
  },
  run: {
    title: "Run published workflows",
    line: "Runs the live version for real, on production’s accounts. Only workflows that start with “Called by another workflow”.",
    scopes: ["workflow:call"],
  },
};

export const TICKS = Object.keys(TEAM_TICKS) as TeamTick[];

/** What is ticked at first. */
export const FIRST_TICKS: readonly TeamTick[] = ["propose"];

const NEEDS_PROPOSE: TeamTick = "accounts";

/** Whether `tick` can be ticked beside `ticked`: accounts serve only the dry runs of an agent that proposes. */
export const canTick = (tick: TeamTick, ticked: readonly TeamTick[]): boolean => tick !== NEEDS_PROPOSE || ticked.includes("propose");

/** `ticked` with `tick` turned the other way, and what needs it gone with it. */
export function toggled(ticked: readonly TeamTick[], tick: TeamTick): TeamTick[] {
  const next = TICKS.filter((t) => (t === tick ? !ticked.includes(t) : ticked.includes(t)));
  return next.filter((t) => canTick(t, next));
}

/** The names `ticked` lets an agent in with. */
export const teamScopes = (ticked: readonly TeamTick[]): string[] => ticked.flatMap((tick) => TEAM_TICKS[tick].scopes);

/** `value`, as {@link keptTicks} wrote it, read back; undefined when it is no such list. */
export function ticksFrom(value: string | null): TeamTick[] | undefined {
  if (value === null) return undefined;
  const named = value === "" ? [] : value.split(" ");
  const ticks = TICKS.filter((tick) => named.includes(tick));
  return ticks.length === named.length && ticks.every((tick) => canTick(tick, ticks)) ? ticks : undefined;
}

export const keptTicks = (ticked: readonly TeamTick[]): string => ticked.join(" ");

/** What an agent holding `scopes` in a shared workspace does there, `whose` accounts it uses said as "your" or "their own". */
export function teamAgentDoes(scopes: readonly string[], whose: string): string[] {
  const does: Record<TeamTick, string> = {
    propose: "Proposes changes",
    accounts: `Uses ${whose} accounts in dry runs`,
    run: "Runs published workflows",
  };
  return TICKS.filter((tick) => scopes.includes(TEAM_TICKS[tick].scopes[0])).map((tick) => does[tick]);
}
