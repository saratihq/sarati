import { isTriggerStep } from "@/lib/copiedReferences";
import { getIrEdges, getIrNodes, type IrDocument, type IrEdge, type IrNode } from "@/lib/irGraph";
import { nameForNewStep } from "@/lib/stepName";
import { freeStepId } from "@/lib/stepIds";

export const REPLY_STEP = "orchestr:respond";

/** Who gets the answer of a workflow's runs, and which of its steps give it. */
export interface Answering {
  /** A chat's visitor, or whoever calls the workflow. */
  asker: "visitor" | "caller";
  /** Its Reply steps: where there are any, only they answer. */
  replies: IrNode[];
  /** Where there are none: its last steps, of which the one that ends last answers. */
  last: IrNode[];
  /** Those of `last` that run together with another of them. */
  racing: ReadonlySet<string>;
}

/** Turns a run takes, by the step each is taken at: the output of an If or a Switch, or whether a step with an error output failed. */
type Way = ReadonlyMap<string, number | "failed" | "went on">;

// The service gives up at as many.
const MOST_WAYS = 32;

// An If, a Switch and a Wait return nothing to answer with.
const RETURNS_NOTHING = new Set(["orchestr:if", "orchestr:switch", "orchestr:wait_for_duration"]);

const portType = (edge: IrEdge): string => edge.port_type ?? "main";
const isLoop = (node: IrNode | undefined): boolean => node?.node_type === "orchestr:loop";
const isRouter = (node: IrNode | undefined): boolean =>
  node?.node_type === "orchestr:if" || node?.node_type === "orchestr:switch";

const isWithin = (inner: Way, outer: Way): boolean => [...inner].every(([step, took]) => outer.get(step) === took);

/** Whether a step's wires lead on to `nodeId`'s next steps, its failure's aside. */
export function leadsOn(doc: IrDocument, nodeId: string): boolean {
  return getIrEdges(doc).some((edge) => edge.source_node_id === nodeId && portType(edge) === "main");
}

/** How a run of `doc` is answered; null for a workflow nobody waits for, like one a webhook or a schedule starts. */
export function answeringOf(doc: IrDocument): Answering | null {
  const nodes = getIrNodes(doc);
  const has = (type: string) => nodes.some((node) => node.node_type === type);
  const asker = has("orchestr:chat") ? "visitor" : has("orchestr:tool_trigger") ? "caller" : null;
  if (!asker) return null;
  const replies = nodes.filter((node) => node.node_type === REPLY_STEP);
  if (replies.length > 0) return { asker, replies, last: [], racing: new Set() };
  const last = lastSteps(doc);
  return { asker, replies, last, racing: runTogether(doc, last) };
}

// As the service has it: nothing but a loop's rounds comes after them, and no loop is around them.
function lastSteps(doc: IrDocument): IrNode[] {
  const nodes = getIrNodes(doc);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const edges = getIrEdges(doc);
  const intoBody = (edge: IrEdge): boolean =>
    portType(edge) === "main" && isLoop(byId.get(edge.source_node_id)) && (edge.source_port ?? 0) === 0;
  const main = edges.filter((edge) => portType(edge) === "main");
  const goesOn = new Set(main.filter((edge) => !intoBody(edge)).map((edge) => edge.source_node_id));
  const aside = new Set(edges.filter((edge) => portType(edge) === "tool").map((edge) => edge.target_node_id));
  const queue = main.filter(intoBody).map((edge) => edge.target_node_id);
  for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
    if (aside.has(at)) continue;
    aside.add(at);
    for (const edge of edges) if (edge.source_node_id === at) queue.push(edge.target_node_id);
  }
  return nodes.filter(
    (node) =>
      !isTriggerStep(node) && !goesOn.has(node.id) && !aside.has(node.id) && !RETURNS_NOTHING.has(node.node_type ?? ""),
  );
}

function runTogether(doc: IrDocument, last: IrNode[]): Set<string> {
  const ways = new Map(last.map(({ id }) => [id, waysTo(doc, id)]));
  const bringsAnother = (a: string, b: string): boolean =>
    ways.get(a)!.some((x) => ways.get(b)!.some((y) => isWithin(x, y) || isWithin(y, x)));
  return new Set(
    last.filter(({ id }) => last.some((other) => other.id !== id && bringsAnother(id, other.id))).map(({ id }) => id),
  );
}

// Every way a run takes to have a last step answer; none where there are too many to tell.
function waysTo(doc: IrDocument, last: string): readonly Way[] {
  const byId = new Map(getIrNodes(doc).map((node) => [node.id, node]));
  const edges = getIrEdges(doc).filter((edge) => portType(edge) !== "tool" && byId.has(edge.source_node_id));
  const handled = new Set(edges.filter((edge) => portType(edge) === "error").map((edge) => edge.source_node_id));
  const known = new Map<string, readonly Way[]>();
  const turnOf = (edge: IrEdge): number | "failed" | "went on" | null => {
    if (portType(edge) === "error") return "failed";
    if (isRouter(byId.get(edge.source_node_id))) return edge.source_port ?? 0;
    return handled.has(edge.source_node_id) ? "went on" : null;
  };
  const follow = (id: string): readonly Way[] => {
    const before = known.get(id);
    if (before) return before;
    // A drawing with a circle in it never runs; no way leads around one.
    known.set(id, []);
    const into = edges.filter((edge) => edge.target_node_id === id);
    const found = into.length === 0 ? [new Map()] : into.flatMap((edge) => taking(follow(edge.source_node_id), edge.source_node_id, turnOf(edge)));
    const each = [...new Map(found.map((way) => [[...way].map(String).sort().join("|"), way])).values()];
    const ways = each.length > MOST_WAYS ? [] : each;
    known.set(id, ways);
    return ways;
  };
  return taking(follow(last), last, handled.has(last) ? "went on" : null);
}

function taking(ways: readonly Way[], step: string, turn: number | "failed" | "went on" | null): Way[] {
  if (turn === null) return [...ways];
  return ways.filter((way) => (way.get(step) ?? turn) === turn).map((way) => new Map([...way, [step, turn]]));
}

/** The Reply step `doc` is offered: after the step that answers today, with what that returns as its answer. After a loop there is none yet, as it holds what every step of each round returned. */
export function replyStepFor(doc: IrDocument, name = "Reply"): { node: IrNode; after: { id: string; port: number }[] } {
  const nodes = getIrNodes(doc);
  const { last = [], racing = new Set<string>() } = answeringOf(doc) ?? {};
  const isAgent = (node: IrNode) => node.node_type === "orchestr:agent";
  const together = last.filter((node) => racing.has(node.id));
  // Of two that run together one is picked, an agent's words first; of two on different ways either is followed.
  const answers = together.length > 0 ? [together.find(isAgent) ?? together[0]!] : last;
  const led = new Set(getIrEdges(doc).map((edge) => (portType(edge) === "tool" ? edge.target_node_id : edge.source_node_id)));
  const end = [...nodes].reverse().find((node) => !led.has(node.id));
  const after = answers.length > 0 ? answers : end ? [end] : [];
  const places = after.map((node) => node.position ?? { x: 0, y: 300 });
  const id = freeStepId(name, nodes.map((node) => node.id), nodes);
  const answer = answers.some(isLoop) ? "" : answers.map((node) => node.id).join(" ?? ");
  return {
    node: {
      id,
      name: nameForNewStep(name),
      node_type: REPLY_STEP,
      type_version: 1,
      parameters: { answer: answer && `{{${answer}}}` },
      position: {
        x: Math.max(0, ...places.map(({ x }) => x)) + 300,
        y: places.length > 0 ? places.reduce((sum, { y }) => sum + y, 0) / places.length : 300,
      },
      metadata: {},
    },
    after: after.map((node) => ({ id: node.id, port: isLoop(node) ? 1 : 0 })),
  };
}

/** What a step's card says about the answer. */
export interface AnswerSaid {
  /** In place of the step's kind, under its name. */
  subtitle?: string;
  /** Under the card. */
  tag?: { text: string; title: string; warns?: true };
}

const AT_THE_END_FOR_WORKFLOWS = {
  text: "Workflows get it when the run ends",
  title: "A workflow that calls this one gets this answer when the run ends. An agent or an API call gets it at once.",
};

/** What the cards of `doc` say about the answer, by step. */
export function answerSaidOn(doc: IrDocument): Map<string, AnswerSaid> {
  const said = new Map<string, AnswerSaid>();
  const answering = answeringOf(doc);
  if (!answering) {
    for (const node of getIrNodes(doc)) {
      if (node.node_type === REPLY_STEP) said.set(node.id, { subtitle: "Nobody waits for it" });
    }
    return said;
  }
  for (const { id } of answering.replies) {
    const goesOn = leadsOn(doc, id);
    if (goesOn && answering.asker === "caller") said.set(id, { tag: AT_THE_END_FOR_WORKFLOWS });
    else said.set(id, { subtitle: goesOn ? "Answers now, the run goes on" : "Answers now" });
  }
  for (const { id } of answering.last) {
    said.set(id, {
      tag: answering.racing.has(id)
        ? {
            text: "Answers if it ends last",
            title: "Two steps are last here, and the one that ends last gives the answer. Add a Reply step to always give the same one.",
            warns: true,
          }
        : { text: "Answers when the run ends", title: "What this step returns is the answer. To answer earlier, add a Reply step." },
    });
  }
  return said;
}
