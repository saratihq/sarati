import type { RunStepInfo } from "@/api/client";
import type { TemplateSentence } from "@/api/templates";
import type { FirstRun } from "@/lib/firstRun";
import { formatCount } from "@/lib/format";
import { isCondition, isFailed, roundsAround } from "@/lib/runRounds";
import { own } from "@/lib/own";

/** What is said of a run that ended about one of the template's lines: done, only partly, or not at all. */
export interface ToldLine {
  mark: "done" | "partly" | "not";
  nodeId: string;
  sentence: TemplateSentence;
}

const MAX_SAID = 300;

const times = (n: number): string => (n === 1 ? "once" : `${formatCount(n)} times`);

/** Whether the template tells of a run once it ended. */
export const tellsAfterwards = (plan: FirstRun | null): plan is FirstRun =>
  plan !== null && (plan.result !== undefined || plan.does.some((line) => line.did));

/** The template's lines for a run that ended, each by how its step went. What stopped the run isn't among them, nor what it never came to. */
export function linesOf({ does }: FirstRun, steps: readonly RunStepInfo[], completed: boolean, nameOf: (nodeId: string) => string): ToldLine[] {
  return does.flatMap(({ node_id: nodeId, did }): ToldLine[] => {
    const name = `“${nameOf(nodeId)}”`;
    const tell = (mark: ToldLine["mark"], sentence: TemplateSentence) => [{ mark, nodeId, sentence }];
    const mine = steps.filter((step) => step.node_id === nodeId && !isCondition(step));
    const failed = mine.filter(isFailed).length;
    const ran = mine.filter((step) => step.status === "completed").length;
    if (mine.length === 0) return completed ? tell("not", { says: `${name} didn't run` }) : [];
    if (failed > 0 && ran > 0) return tell("partly", { says: `${name} failed ${formatCount(failed)} of ${times(failed + ran)}` });
    if (failed > 0) return completed ? tell("partly", { says: `${name} failed, and the run went on` }) : [];
    if (ran === 0) return [];
    // A run that stopped may not have gone through all the rounds the sentence speaks of.
    const allOfIt = completed || roundsAround(mine[0]!).length === 0;
    return tell("done", allOfIt && did ? did : { says: `${name} ran ${times(ran)}` });
  });
}

/** What a completed run came to: the text its step returned, else the template's own words, which hold only where each of its `lines` was done. */
export function resultOf({ result }: FirstRun, outputs: Record<string, unknown> | undefined, lines: readonly ToldLine[]): string | undefined {
  const says = lines.every((line) => line.mark === "done") ? result?.says : undefined;
  if (!result?.from) return says;
  const returned = own(outputs ?? {}, result.from.node_id) as Record<string, unknown> | null | undefined;
  const text = returned && typeof returned === "object" ? own(returned, result.from.field) : undefined;
  return typeof text === "string" && text.trim() !== "" && text.length <= MAX_SAID ? text.trim() : says;
}
