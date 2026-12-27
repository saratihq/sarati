"use client";

import { CornerUpLeft, Plus } from "lucide-react";
import { Fragment } from "react";
import { Button } from "@/components/ui/button";
import { answeringOf, leadsOn, REPLY_STEP, type Answering } from "@/lib/answering";
import type { IrDocument, IrNode } from "@/lib/irGraph";
import { useWorkflow } from "@/store/useWorkflow";

/** The names of `steps` in bold, `word` before the last one. */
function Names({ steps, word }: { steps: IrNode[]; word: "and" | "or" }) {
  return steps.map((step, i) => (
    <Fragment key={step.id}>
      {i > 0 && (i === steps.length - 1 ? ` ${word} ` : ", ")}
      <strong style={{ color: "var(--orchestr-ink)" }}>{step.name?.trim() || step.id}</strong>
    </Fragment>
  ));
}

function WhoAnswers({ doc, answering }: { doc: IrDocument; answering: Answering }) {
  const { asker, replies, last, racing } = answering;
  const visitor = asker === "visitor";
  const who = visitor ? "The visitor" : "Whoever calls it";
  if (replies.length > 0) {
    const goesOn = replies.some((step) => leadsOn(doc, step.id));
    return (
      <>
        {who} gets it from <Names steps={replies} word="or" />
        {replies.length > 1 && ", whichever runs first"}
        {goesOn && ", and the run goes on after it"}.
        {goesOn && !visitor && " Another workflow that calls it gets it when the run ends."}
      </>
    );
  }
  if (racing.size > 0) {
    const together = last.filter((step) => racing.has(step.id));
    return (
      <>
        <Names steps={together} word="and" /> are {together.length === 2 ? "both" : "all"} last, so{" "}
        {who.charAt(0).toLowerCase() + who.slice(1)} gets the one that ends last. To always give the same one, add a Reply
        step.
      </>
    );
  }
  if (last.length === 0) return <>No step gives an answer yet. Add a Reply step to say what {visitor ? "the visitor" : "it"} gets.</>;
  return (
    <>
      {who} gets what the last step returns, <Names steps={last} word="or" />, once the whole run has ended. To answer
      earlier, add a Reply step.
    </>
  );
}

/** In the settings of a chat or of a workflow others call: which step answers, and when. */
export function AnswerBox({ onOpenStep }: { onOpenStep?: (nodeId: string) => void }) {
  const doc = useWorkflow((s) => s.workflowJson);
  const addReplyStep = useWorkflow((s) => s.addReplyStep);
  const answering = doc && answeringOf(doc);
  if (!answering) return null;
  const add = () => {
    const id = addReplyStep();
    if (id) onOpenStep?.(id);
  };
  return (
    <div className="rounded-md p-2.5 space-y-2" style={{ border: "1px solid var(--orchestr-line)" }} data-testid="answer-box">
      <div className="flex items-center gap-1.5">
        <CornerUpLeft size={12} style={{ color: "var(--orchestr-ink-muted)" }} />
        <span className="text-[11px] font-medium" style={{ color: "var(--orchestr-ink)" }}>
          The answer
        </span>
      </div>
      <p className="text-[11px] leading-relaxed" style={{ color: "var(--orchestr-ink-muted)" }}>
        <WhoAnswers doc={doc} answering={answering} />
      </p>
      {answering.replies.length === 0 && (
        <Button variant="secondary" size="sm" onClick={add}>
          <Plus /> Add a Reply step
        </Button>
      )}
    </div>
  );
}

/** Under a Reply step's field: who gets it, and when. */
export function ReplyNote({ node }: { node: IrNode }) {
  const doc = useWorkflow((s) => s.workflowJson);
  if (!doc || node.node_type !== REPLY_STEP) return null;
  const asker = answeringOf(doc)?.asker;
  const goesOn = leadsOn(doc, node.id);
  return (
    <p
      className="text-[11px] m-0 p-2 rounded-lg leading-relaxed"
      style={{ background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink-muted)" }}
      data-testid="reply-note"
    >
      {asker === "visitor" && `The visitor gets this as soon as the step runs.${goesOn ? " The steps after it go on without them." : ""}`}
      {asker === "caller" &&
        "An agent or an API call gets this as soon as the step runs. Another workflow that calls this one gets it when the run ends."}
      {!asker && "Nobody hears this reply. Only a chat, an agent, an API call or another workflow waits for an answer."}
    </p>
  );
}
