"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import ConnectAppButton from "@/components/ConnectAppButton";
import { FIELD_STYLE, OPTION_STYLE } from "@/components/ListField";
import NodeIcon from "@/components/NodeIcon";
import type { EnvironmentSlot } from "@/api/environments";
import { accountCalled, accountChoice, appDisplayName, connectionInSlot } from "@/lib/connections";
import { leaveFocusAround } from "@/lib/focusReturn";
import { listed } from "@/lib/format";
import { ENVIRONMENTS_PAGE } from "@/lib/settingsRoutes";
import { inUse, runsAsSet, setElsewhere, type ReleaseAccount, type ReleaseAccounts as Accounts } from "@/lib/useReleaseCheck";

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
  if (!accounts.mayAssign || setElsewhere(row) || inUse(row)) return <Quiet>{notServing(slot)}</Quiet>;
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

const works = (slot: EnvironmentSlot): boolean => slot.status === "active";

function notServing(slot: EnvironmentSlot | null): string {
  if (!slot) return "not set";
  return works(slot) ? "doesn't fit" : "doesn't work";
}

const starting = (called: string): string => (called.startsWith("the account") ? `T${called.slice(1)}` : called);

const otherWorkflows = (count: number): string => (count === 1 ? "1 other workflow" : `${count} other workflows`);

const NEEDS = new Map([
  ["needs_managed_slot", "a one-click account"],
  ["needs_own_credentials_slot", "an account with its own credentials"],
]);

/** Which account the steps need that the one that is set can't run, in half a sentence; null where the service doesn't say. */
function needOf({ unserved, unfit }: ReleaseAccount): string | null {
  const need = NEEDS.get(unfit ?? "");
  return need ? `${unserved.length === 1 ? "it needs" : "they need"} ${need}` : null;
}

/** What becomes of the account that is set and can't run the version: which one takes its place, and for whom else, or that it stays because others run on it. */
function outcome(row: ReleaseAccount, slot: EnvironmentSlot): ReactNode {
  const { choices, picked, unserved, other_workflows: others } = row;
  const among = [connectionInSlot(slot), ...choices];
  const called = accountCalled(among[0], among);
  const need = needOf(row);
  const cannot = `can't run ${listed(unserved.map((name) => `“${name}”`))}${need ? `: ${need}` : ""}`;
  const fact = `${starting(called)} ${works(slot) ? cannot : "no longer works"}`;
  if (inUse(row)) {
    return (
      <>
        {fact}
        {need ? ". " : ", and "}
        {otherWorkflows(others)} {others === 1 ? "runs" : "run"} on {need ? called : "it"}. Change it under{" "}
        <Link href={ENVIRONMENTS_PAGE} target="_blank" className="font-medium underline underline-offset-2" style={{ color: "inherit" }}>
          Environments
        </Link>
        .
      </>
    );
  }
  const next = picked ? starting(accountCalled(picked, among)) : `The one you ${choices.length === 0 ? "connect" : "pick"}`;
  return `${fact}. ${next} takes its place${others > 0 ? `, also for ${otherWorkflows(others)}` : ""}.`;
}

function whyNot({ why, other_workflows: others }: ReleaseAccount): string {
  if (others === 0) return why ?? "";
  return `${why} ${otherWorkflows(others)} there ${others === 1 ? "uses" : "use"} it too.`;
}

function Note({ children }: { children: ReactNode }) {
  return (
    <p className="m-0 mt-1 text-xs leading-relaxed wrap-anywhere" style={{ color: "var(--orchestr-warning)" }}>
      {children}
    </p>
  );
}

function Aside({ environment, row, mayAssign }: { environment?: string; row: ReleaseAccount; mayAssign: boolean }) {
  if (runsAsSet(row) || setElsewhere(row)) return null;
  const yours = mayAssign && !row.picked && row.choices.length > 0;
  return (
    <>
      {row.slot && <Note>{mayAssign ? outcome(row, row.slot) : whyNot(row)}</Note>}
      {row.steps_differ && (
        <Note>
          {`Your steps use different ${appDisplayName(row.app)} accounts. ${environment ? `In ${environment}` : "Live"}, they all run as one.${yours ? " Pick it." : ""}`}
        </Note>
      )}
    </>
  );
}

/** Whose workflows run on what this release sets where nothing is set yet, or who sets it. */
function reach(environment: string | undefined, { rows, mayAssign, shared }: Accounts): ReactNode {
  const open = rows.filter((row) => !runsAsSet(row));
  if (open.length > 0 && !mayAssign) return `An owner or admin picks ${open.length === 1 ? "this one" : "these"}.`;
  const first = open.filter((row) => row.slot === null);
  if (first.length === 0) return null;
  const those = first.length === 1 ? `this ${appDisplayName(first[0].app)} account` : "these accounts";
  const workflows = environment ? `workflows in ${environment}` : "live workflows";
  return shared ? `Everyone's ${workflows} will use ${those}, not only yours.` : `All your ${workflows} use ${those}.`;
}

/** What a version's apps run as once it is released: what is set in its environment, and what the release sets. Without `environment` it goes live. */
export default function ReleaseAccounts({ environment, accounts, busy }: { environment?: string; accounts: Accounts; busy: boolean }) {
  if (accounts.rows.length === 0) return null;
  const heading = environment ? `${environment} runs as` : "When live, it runs as";
  const says = reach(environment, accounts);
  return (
    <section aria-label={heading} className="mt-4 -mx-6 px-6 max-h-[40vh] overflow-y-auto shrink-0">
      <h3 className="m-0 mb-2 text-xs font-semibold" style={{ color: "var(--orchestr-ink)" }}>
        {heading}
      </h3>
      <ul className="m-0 p-0 list-none rounded-xl" style={{ border: "1px solid var(--orchestr-line)" }}>
        {accounts.rows.map((row, i) => (
          <li key={row.app} className="px-3 py-1.5" style={i > 0 ? { borderTop: "1px solid var(--orchestr-line)" } : undefined}>
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 min-h-9 text-[13px]">
              <NodeIcon nodeType={`${row.app}.connection`} size={18} />
              <span className="shrink-0 font-medium" style={{ color: "var(--orchestr-ink)" }}>
                {appDisplayName(row.app)}
              </span>
              <span className="ml-auto min-w-0 flex items-center gap-2">
                <RunsAs row={row} accounts={accounts} busy={busy} />
              </span>
            </div>
            <Aside environment={environment} row={row} mayAssign={accounts.mayAssign} />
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
