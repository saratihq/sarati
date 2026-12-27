"use client";

import type { ReactNode } from "react";
import ConnectAppButton from "@/components/ConnectAppButton";
import { FIELD_STYLE, OPTION_STYLE } from "@/components/ListField";
import NodeIcon from "@/components/NodeIcon";
import { accountChoice, appDisplayName, connectionInSlot } from "@/lib/connections";
import { leaveFocusAround } from "@/lib/focusReturn";
import { runsAsSet, setElsewhere, type ReleaseAccount, type ReleaseAccounts as Accounts } from "@/lib/useReleaseCheck";

function Named({ children }: { children: string }) {
  return (
    <span className="truncate" title={children} style={{ color: "var(--orchestr-ink)" }}>
      {children}
    </span>
  );
}

function Quiet({ children }: { children: string }) {
  return (
    <span className="shrink-0 text-xs" style={{ color: "var(--orchestr-ink-subtle)" }}>
      {children}
    </span>
  );
}

function RunsAs({ row, accounts, busy }: { row: ReleaseAccount; accounts: Accounts; busy: boolean }) {
  const { app, slot, choices, picked } = row;
  const appName = appDisplayName(app);
  if (slot && runsAsSet(row)) {
    return (
      <>
        <Named>{accountChoice(connectionInSlot(slot))}</Named>
        <Quiet>already set</Quiet>
      </>
    );
  }
  if (!accounts.mayAssign || setElsewhere(row)) return <Quiet>{slot ? "doesn't work" : "not set"}</Quiet>;
  if (choices.length === 0) {
    return (
      <span ref={leaveFocusAround}>
        <ConnectAppButton app={app} appName={appName} variant="secondary" size="sm" disabled={busy} onConnected={(id) => accounts.connected(app, id)} />
      </span>
    );
  }
  if (picked && choices.length === 1) return <Named>{accountChoice(picked)}</Named>;
  return (
    <select
      aria-label={`${appName} account`}
      value={picked?.id ?? ""}
      disabled={busy}
      onChange={(e) => accounts.pick(app, e.target.value)}
      className="min-w-0 max-w-full h-8 px-2 rounded-lg text-[13px] text-ellipsis"
      style={picked ? FIELD_STYLE : { ...FIELD_STYLE, borderColor: "var(--orchestr-warning)", color: "var(--orchestr-warning)" }}
    >
      {!picked && (
        <option value="" disabled style={OPTION_STYLE}>
          Pick an account
        </option>
      )}
      {choices.map((choice) => (
        <option key={choice.id} value={choice.id} style={{ ...OPTION_STYLE, color: "var(--orchestr-ink)" }}>
          {accountChoice(choice, choices)}
        </option>
      ))}
    </select>
  );
}

function othersUseIt(count: number): string {
  if (count === 0) return "";
  return count === 1 ? " 1 other workflow there uses it too." : ` ${count} other workflows there use it too.`;
}

function Aside({ environment, row }: { environment: string; row: ReleaseAccount }) {
  if (runsAsSet(row) || setElsewhere(row)) return null;
  const said = [
    ...(row.slot && row.why ? [`${row.why}${othersUseIt(row.other_workflows)}`] : []),
    ...(row.steps_differ ? [`Your steps name different accounts. ${environment} uses one for all of them.`] : []),
  ];
  return said.map((line) => (
    <p key={line} className="m-0 mt-1 text-xs leading-relaxed wrap-anywhere" style={{ color: "var(--orchestr-warning)" }}>
      {line}
    </p>
  ));
}

/** Whose workflows run on what this release sets, or who sets it. */
function reach(environment: string, { rows, mayAssign, shared }: Accounts): ReactNode {
  const open = rows.filter((row) => !runsAsSet(row));
  if (open.length === 0) return null;
  if (!mayAssign) return `An owner or admin picks ${open.length === 1 ? "this one" : "these"}.`;
  const those = open.length === 1 ? `this ${appDisplayName(open[0].app)} account` : "these accounts";
  return shared
    ? `Everyone's workflows in ${environment} will use ${those}, not only yours.`
    : `${environment} then uses ${those} for all your workflows.`;
}

/** What an environment runs a version's apps as once it is released: what is set there, and what the release sets. */
export default function ReleaseAccounts({ environment, accounts, busy }: { environment: string; accounts: Accounts; busy: boolean }) {
  if (accounts.rows.length === 0) return null;
  const heading = `${environment} runs as`;
  const says = reach(environment, accounts);
  return (
    <section aria-label={heading} className="mt-4 -mx-6 px-6 max-h-[40vh] overflow-y-auto shrink-0">
      <h3 className="m-0 mb-2 text-xs font-semibold" style={{ color: "var(--orchestr-ink)" }}>
        {heading}
      </h3>
      <ul className="m-0 p-0 list-none rounded-xl" style={{ border: "1px solid var(--orchestr-line)" }}>
        {accounts.rows.map((row, i) => (
          <li key={row.app} className="px-3 py-1.5" style={i > 0 ? { borderTop: "1px solid var(--orchestr-line)" } : undefined}>
            <div className="flex items-center gap-2.5 min-h-9 text-[13px]">
              <NodeIcon nodeType={`${row.app}.connection`} size={18} />
              <span className="shrink-0 font-medium" style={{ color: "var(--orchestr-ink)" }}>
                {appDisplayName(row.app)}
              </span>
              <span className="ml-auto min-w-0 flex items-center gap-2">
                <RunsAs row={row} accounts={accounts} busy={busy} />
              </span>
            </div>
            <Aside environment={environment} row={row} />
          </li>
        ))}
      </ul>
      {says && (
        <p className="mt-2 mb-0 text-xs leading-relaxed" style={{ color: "var(--orchestr-ink-muted)" }}>
          {says}
        </p>
      )}
    </section>
  );
}
