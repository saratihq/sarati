import type { ReactNode } from "react";
import Link from "next/link";
import type { MissingVariable, SlotGap, SlotRefusal } from "@/api/environments";
import { RefusalNote } from "@/components/ui/refusal-note";
import { appDisplayName } from "@/lib/connections";
import type { ReleaseBlock } from "@/lib/useReleaseCheck";

const ENVIRONMENTS = "/integrations?picker=0#environments";
const VARIABLES = "/integrations?picker=0#variables";

interface Reason {
  key: string;
  why: ReactNode;
  href: string;
  todo: string;
}

function usedBy(steps: string[]): string {
  const more = steps.length - 1;
  return more === 0 ? `“${steps[0]}” uses` : `“${steps[0]}” and ${more === 1 ? "one more step" : `${more} more steps`} use`;
}

// What can be said shorter than the service does; any other reason is said in its own sentence.
const SHORT: Record<string, { why: (environment: string, app: string, steps: string[]) => string; todo: string }> = {
  empty_slot: {
    why: (environment, app, steps) => `${environment} has no ${app} account, which ${usedBy(steps)}.`,
    todo: "Assign one in Environments",
  },
  inactive_slot: {
    why: (environment, app, steps) => `${environment}’s ${app} account, which ${usedBy(steps)}, no longer works.`,
    todo: "Assign another in Environments",
  },
};

function accountReasons(environment: string, refusal: SlotRefusal): Reason[] {
  const gaps = [...(refusal.triggers ?? []), ...refusal.steps];
  if (gaps.length === 0 || gaps.some((gap) => !SHORT[gap.reason ?? ""])) {
    return [{ key: "accounts", why: refusal.detail, href: ENVIRONMENTS, todo: "Open Environments" }];
  }
  const kinds = new Map<string, SlotGap[]>();
  for (const gap of gaps) {
    const kind = `${gap.reason} ${gap.app}`;
    kinds.set(kind, [...(kinds.get(kind) ?? []), gap]);
  }
  return [...kinds].map(([key, same]) => {
    const { why, todo } = SHORT[same[0].reason ?? ""];
    return { key, why: why(environment, appDisplayName(same[0].app), same.map((gap) => gap.node_name)), href: ENVIRONMENTS, todo };
  });
}

function variableReason(environment: string, { name, node_name, exists }: MissingVariable): Reason {
  return {
    key: `variable ${name}`,
    why: (
      <>
        {exists ? `${environment} has no value for ` : "This workspace has no variable "}
        <code className="font-mono font-semibold">{name}</code>, which “{node_name}” uses.
      </>
    ),
    href: VARIABLES,
    todo: exists ? "Set it in Variables" : "Add it in Variables",
  };
}

function Line({ reason }: { reason: Reason }) {
  return (
    <>
      {reason.why}{" "}
      <Link
        href={reason.href}
        target="_blank"
        className="font-medium underline underline-offset-2 whitespace-nowrap"
        style={{ color: "inherit" }}
      >
        {reason.todo}
      </Link>
    </>
  );
}

/** Why a version can't go live in an environment, one line for each thing missing there, with where to set it. */
export default function ReleaseBlockedNote({ environment, accounts, variables, said }: ReleaseBlock) {
  const reasons = [
    ...(accounts ? accountReasons(environment, accounts) : []),
    ...variables.map((one) => variableReason(environment, one)),
    ...(said ? [{ key: "said", why: `${said}.`, href: VARIABLES, todo: "Open Variables" }] : []),
  ];
  return (
    <RefusalNote>
      {reasons.length === 1 ? (
        <Line reason={reasons[0]} />
      ) : (
        <ul className="m-0 pl-4 list-disc flex flex-col gap-1.5">
          {reasons.map((reason) => (
            <li key={reason.key}>
              <Line reason={reason} />
            </li>
          ))}
        </ul>
      )}
    </RefusalNote>
  );
}
