import type { ReactNode } from "react";
import Link from "next/link";
import type { AccountGap, MissingVariable } from "@/api/environments";
import { RefusalNote } from "@/components/ui/refusal-note";
import { codeStepsUnchecked } from "@/lib/codeSteps";
import { VARIABLES_PAGE } from "@/lib/settingsRoutes";
import type { ReleaseFindings } from "@/lib/useReleaseCheck";

const ENVIRONMENTS = "/integrations?picker=0#environments";

interface Reason {
  key: string;
  why: ReactNode;
  /** Where to put it right, outside the dialog. */
  go?: { href: string; todo: string };
}

const accountReason = ({ app, reason, why }: AccountGap): Reason => ({
  key: `${app} ${reason}`,
  why,
  go: { href: ENVIRONMENTS, todo: reason === "empty_slot" ? "Assign one in Environments" : "Assign another in Environments" },
});

const GO = {
  accounts: { href: ENVIRONMENTS, todo: "Open Environments" },
  variables: { href: VARIABLES_PAGE, todo: "Open Variables" },
  changed: undefined,
} as const;

const saidReason = ({ words, about }: NonNullable<ReleaseFindings["said"]>): Reason => ({
  key: "said",
  why: words.endsWith(".") ? words : `${words}.`,
  go: GO[about],
});

function variableReason(environment: string, { name, node_name, exists }: MissingVariable): Reason {
  return {
    key: `variable ${name}`,
    why: (
      <>
        {exists ? `${environment} has no value for ` : "This workspace has no variable "}
        <code className="font-mono font-semibold">{name}</code>, which &quot;{node_name}&quot; uses.
      </>
    ),
    go: { href: VARIABLES_PAGE, todo: exists ? "Set it in Variables" : "Add it in Variables" },
  };
}

function Line({ reason }: { reason: Reason }) {
  return (
    <>
      {reason.why}{" "}
      {reason.go && (
        <Link
          href={reason.go.href}
          target="_blank"
          className="font-medium underline underline-offset-2 whitespace-nowrap"
          style={{ color: "inherit" }}
        >
          {reason.go.todo}
        </Link>
      )}
    </>
  );
}

/** What a dialog says before it releases a version: one line for each thing the environment lacks, with where to set it, and in a line of its own the Code steps nobody could check, which hold nothing back. */
export default function ReleaseBlockedNote({ environment, accounts, variables, said, codeSteps }: ReleaseFindings) {
  const reasons = [
    ...accounts.map(accountReason),
    ...variables.map((one) => variableReason(environment, one)),
    ...(said ? [saidReason(said)] : []),
  ];
  const unchecked = codeStepsUnchecked(codeSteps, environment);
  return (
    <>
      {reasons.length > 0 && (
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
      )}
      {unchecked && (
        <p role="status" className="mt-3 mb-0 text-xs leading-relaxed shrink-0 wrap-anywhere" style={{ color: "var(--orchestr-warning)" }}>
          {unchecked}
        </p>
      )}
    </>
  );
}
