import { isTriggerStep, namesRead } from "@/lib/copiedReferences";
import { getIrNodes, stepsBefore, type IrDocument, type IrNode } from "@/lib/irGraph";
import { namesOfTheRun } from "@/lib/stepIds";

/** The last output seen of each step, by its id, and of the trigger as `trigger`. */
type Samples = Record<string, unknown>;

const NOT_TESTED_ALONE = new Set([
  "orchestr:if",
  "orchestr:switch",
  "orchestr:wait_for_event",
  // It would wait in full, and hold one of the workspace's tests until then.
  "orchestr:wait_for_duration",
  "orchestr:loop",
  // The agent's tools come from canvas edges, which an isolated single-node test can't carry.
  "orchestr:agent",
  // Call-workflow runs a whole sub-workflow in an env, which a single-node test can't stand up.
  "orchestr:call_workflow",
]);

/** Whether a step has a "Test this step". */
export function canTestAlone(node: IrNode): boolean {
  return Boolean(node.node_type) && !isTriggerStep(node) && !NOT_TESTED_ALONE.has(node.node_type!);
}

/**
 * What a test of `tested`, a step or an agent and its tools, takes along: the last output of all it
 * reads, and an empty one for what has none yet, which `missing` names. What stands behind a `??` is
 * read only where nothing before it is known to have a value.
 */
export function dataForTest(doc: IrDocument, tested: IrNode[], samples: Samples): { scope: Samples; missing: string[] } {
  const nodes = getIrNodes(doc);
  const known = new Set([...nodes.map(({ id }) => id), ...namesOfTheRun(nodes)]);
  const names = new Set<string>();
  const alongside = new Set<string>();
  for (const node of tested) {
    const { read, inCode, mayReadMore } = namesRead(node, samples);
    // In code a name after `steps` can be a method of it, such as `steps.hasOwnProperty`.
    for (const name of [...read, ...inCode.filter((name) => known.has(name))]) names.add(name);
    if (mayReadMore) stepsBefore(doc, node.id).forEach((name) => alongside.add(name));
    if (["orchestr:agent", "orchestr:code"].includes(node.node_type ?? "")) alongside.add("trigger");
  }
  const has = (name: string) => Object.hasOwn(samples, name);
  const own = tested[0]?.id;
  const scope: Samples = {};
  const missing: string[] = [];
  // Never the step's own id: it collides with the step in the plan the service makes.
  for (const name of [...names].filter((name) => name !== own)) {
    scope[name] = has(name) ? samples[name] : {};
    if (!has(name)) missing.push(name);
  }
  for (const name of [...alongside].filter((name) => name !== own && has(name))) scope[name] = samples[name];
  return { scope, missing };
}

/** The steps `missing` stands for in the order they run, each with its name; a name no step has comes last, as it is written. */
function stepsMissing(doc: IrDocument, missing: string[]): { label: string; step: IrNode | undefined; before: number }[] {
  const nodes = getIrNodes(doc);
  return missing
    .map((name) => {
      const step = nodes.find((node) => (isTriggerStep(node) ? name === "trigger" : name === node.id));
      return {
        step,
        label: step ? step.name?.trim() || step.id : `{{${name}}}`,
        before: step ? stepsBefore(doc, step.id).size : Infinity,
      };
    })
    .sort((a, b) => (a.before === b.before ? 0 : a.before - b.before));
}

/** What the question before a test with empty values says: whose data is missing, and which step to get it from first, if one of them can give it. */
export function whereToGet(doc: IrDocument, missing: string[], samples: Samples): { labels: string[]; first: IrNode | undefined } {
  const steps = stepsMissing(doc, missing);
  // A step in a loop that reads the loop's item can only be tested with empty values itself.
  const canGive = (step: IrNode) =>
    isTriggerStep(step) || (canTestAlone(step) && stepsMissing(doc, dataForTest(doc, [step], samples).missing).every((needed) => needed.step));
  return { labels: steps.map(({ label }) => label), first: steps.find(({ step }) => step && canGive(step))?.step };
}
