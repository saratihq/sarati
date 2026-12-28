import { DomainError } from '../common/domain-error';
import { isRecord } from '../common/json-util';
import { appName } from '../connections/app-name';
import {
  type AccountProblem,
  accountProblemFact,
  accountProblemText,
  whoStops,
} from '../connections/environment-account-texts';
import type { EnvironmentPlace } from '../connections/environment-place';
import type { KeyTrouble } from '../connections/refused-key';
import {
  connectionIdOf,
  planRunAs,
  type RunAsAccounts,
  type RunAsDecision,
  type SlotAccount,
  type SlotRefusalReason,
  type StepRunAs,
  stepsRunningAsAccounts,
} from '../connections/run-as-account';
import { decideTriggerSlots, type TriggerNode } from '../triggers/canvas/trigger-kind';

/** An environment a check predicts a run under. */
export interface NamedEnvironment {
  id: string;
  name: string;
}

/** The steps of `document` a run under `environment` would refuse — the run-as rule's own answer, dry. */
export async function stepsRefusedIn(
  document: unknown,
  environment: NamedEnvironment,
  accounts: RunAsAccounts,
): Promise<StepRunAs[]> {
  // An environment run takes every account from its slots, so no runner is consulted.
  const scope = { externalUserId: '', environmentId: environment.id, environment: environment.name };
  const plan = await planRunAs(document, scope, accounts);
  return plan.filter((step) => step.decision.kind === 'refused');
}

// The app triggers whose slot under `environment`, the account their activation would listen as, can't serve them.
async function triggersRefusedIn(
  document: unknown,
  environment: NamedEnvironment,
  accounts: Pick<RunAsAccounts, 'resolveSlotConnection' | 'environmentPlaceOf'>,
): Promise<StepRunAs[]> {
  const decided = await decideTriggerSlots(
    triggerNodesOf(document),
    () => placeOf(environment, accounts),
    (app) => accounts.resolveSlotConnection(environment.id, app),
  );
  return decided
    .filter((trigger) => trigger.decision.kind === 'refused')
    .map((trigger) => ({
      node_id: trigger.nodeId,
      node_name: trigger.name,
      app: trigger.slot.app,
      managed_only: trigger.slot.managedOnly,
      decision: trigger.decision,
    }));
}

function triggerNodesOf(document: unknown): TriggerNode[] {
  const nodes = isRecord(document) && Array.isArray(document.nodes) ? document.nodes : [];
  return nodes.flatMap((node) => {
    if (!isRecord(node) || typeof node.id !== 'string' || typeof node.node_type !== 'string') return [];
    const metadata = isRecord(node.metadata) ? node.metadata : undefined;
    const name = typeof node.name === 'string' ? node.name : undefined;
    return [
      {
        id: node.id,
        node_type: node.node_type,
        ...(name ? { name } : {}),
        ...(metadata ? { metadata } : {}),
      },
    ];
  });
}

// The order a refusal names them in.
const REASONS: readonly SlotRefusalReason[] = [
  'empty_slot',
  'wrong_app_slot',
  'needs_managed_slot',
  'needs_own_credentials_slot',
  'inactive_slot',
];

/** The 428 a check refuses `environment`'s version with, naming the apps its slots can't run there; `instead`, a sentence, is what else the caller could do. */
export function slotRefusalError(
  place: EnvironmentPlace,
  steps: StepRunAs[],
  triggers: StepRunAs[] = [],
  instead?: string,
): DomainError {
  const refused = [...triggers, ...steps];
  const present = REASONS.filter((reason) => withReason(refused, reason).length > 0);
  const problems = present.flatMap((reason) => problemsOf(reason, withReason(refused, reason)));
  const who = whoStops(problems, refused.map(quotedName));
  const message = accountProblemText(place, problems, `${who} can't run there`);
  return new DomainError(instead ? `${message} ${instead}` : message, 428, {
    code: codeOf(new Set(present)),
    environment: place.name,
    apps: appsOf(refused),
    steps: steps.map(refusedNode),
    ...(triggers.length > 0 ? { triggers: triggers.map(refusedNode) } : {}),
  });
}

const problemsOf = (reason: SlotRefusalReason, steps: StepRunAs[]): AccountProblem[] =>
  reason === 'inactive_slot' ? endedProblems(steps) : [problemOf(reason, steps)];

// Accounts that stopped working by themselves, then those whose pasted key is why.
function endedProblems(steps: StepRunAs[]): AccountProblem[] {
  return ENDED.flatMap(([kind, trouble]) => {
    const apps = appsOf(steps.filter(({ decision }) => keyTroubleOf(decision) === trouble)).map(appName);
    return apps.length > 0 ? [{ kind, apps }] : [];
  });
}

const ENDED = [
  ['ended', undefined],
  ['key_refused', 'refused'],
  ['key_unreadable', 'unreadable'],
] as const;

const keyTroubleOf = (decision: RunAsDecision): KeyTrouble | undefined =>
  decision.kind === 'refused' ? decision.refusedKey?.trouble : undefined;

function problemOf(reason: Exclude<SlotRefusalReason, 'inactive_slot'>, steps: StepRunAs[]): AccountProblem {
  const apps = appsOf(steps).map(appName);
  const runsOnly = steps.map(quotedName);
  switch (reason) {
    case 'empty_slot':
      return { kind: 'missing', apps };
    case 'wrong_app_slot':
      return { kind: 'other_app', apps };
    case 'needs_managed_slot':
      return { kind: 'needs_one_click', apps, runsOnly };
    case 'needs_own_credentials_slot':
      return { kind: 'needs_own_credentials', apps, runsOnly };
  }
}

function quotedName(node: StepRunAs): string {
  return `"${node.node_name}"`;
}

/** `environment` as a message names it. */
export async function placeOf(
  environment: NamedEnvironment,
  accounts: Pick<RunAsAccounts, 'environmentPlaceOf'>,
): Promise<EnvironmentPlace> {
  return (await accounts.environmentPlaceOf(environment.id)) ?? { name: environment.name, personal: false };
}

function refusedNode(node: StepRunAs): Record<string, unknown> {
  return {
    node_id: node.node_id,
    node_name: node.node_name,
    app: node.app,
    reason: node.decision.kind === 'refused' ? node.decision.reason : null,
  };
}

function codeOf(present: ReadonlySet<SlotRefusalReason>): string {
  if (present.has('empty_slot')) return 'environment_slots_empty';
  return present.has('inactive_slot') ? 'environment_slots_inactive' : 'environment_slots_unfit';
}

function withReason(steps: StepRunAs[], reason: SlotRefusalReason): StepRunAs[] {
  return steps.filter((step) => step.decision.kind === 'refused' && step.decision.reason === reason);
}

function appsOf(steps: StepRunAs[]): string[] {
  return [...new Set(steps.map((step) => step.app))].sort();
}

/** What an environment's slots can't serve in a document: the app triggers and the steps a run there would refuse. */
export interface EnvSlotGaps {
  triggers: StepRunAs[];
  steps: StepRunAs[];
  /** The environment as the refusal names it; null without gaps. */
  place: EnvironmentPlace | null;
}

/** The app triggers whose slot can't serve them and the steps whose slots can't run them, under `environment`. */
export async function envSlotGaps(
  document: unknown,
  environment: NamedEnvironment,
  accounts: RunAsAccounts,
): Promise<EnvSlotGaps> {
  const triggers = await triggersRefusedIn(document, environment, accounts);
  const steps = await stepsRefusedIn(document, environment, accounts);
  const place = triggers.length + steps.length > 0 ? await placeOf(environment, accounts) : null;
  return { triggers, steps, place };
}

/** The refusal a promote gives for these gaps, or null when there are none. */
export function slotGapsRefusal({ place, steps, triggers }: EnvSlotGaps): DomainError | null {
  return place && slotRefusalError(place, steps, triggers);
}

/** One app an environment's account can't serve, for one reason; `why` says it in a sentence that names the steps. */
export interface AccountGap {
  app: string;
  reason: SlotRefusalReason;
  why: string;
}

/** These gaps one app and reason at a time, in the words and the order of {@link slotGapsRefusal}. */
export function accountGapsOf({ place, steps, triggers }: EnvSlotGaps): AccountGap[] {
  if (!place) return [];
  return REASONS.flatMap((reason) => {
    const refused = withReason([...triggers, ...steps], reason);
    return appsOf(refused).map((app) => {
      const its = refused.filter((step) => step.app === app);
      const problems = problemsOf(reason, its);
      const who = whoStops(problems, its.map(quotedName));
      return { app, reason, why: accountProblemFact(place, problems, `${who} can't run there`) };
    });
  });
}

/** An app a document needs an environment's account for. */
export interface AppNeed {
  app: string;
  /** The accounts its steps and triggers name, which an environment passes over (#18). */
  named: string[];
  /** One of its triggers runs only on an account that uses its own credentials. */
  ownCredentials: boolean;
}

/** Each app `document` needs an environment's account for, its triggers' first, by the predicates {@link envSlotGaps} judges by. */
export async function appNeedsOf(document: unknown): Promise<AppNeed[]> {
  const nobody = () => Promise.resolve({ name: '', personal: false });
  const triggers = await decideTriggerSlots(triggerNodesOf(document), nobody, () => Promise.resolve(null));
  const wants = [
    ...triggers.map(({ nodeId, slot }) => ({
      app: slot.app,
      connectionId: connectionIdOf(parametersOf(document, nodeId)),
      ownCredentials: slot.ownCredentialsOnly,
    })),
    ...stepsRunningAsAccounts(document).map((step) => ({ ...step, ownCredentials: false })),
  ];
  return [...new Set(wants.map((want) => want.app))].map((app) => {
    const its = wants.filter((want) => want.app === app);
    return {
      app,
      named: [...new Set(its.flatMap(({ connectionId }) => connectionId?.toLowerCase() ?? []))],
      ownCredentials: its.some((want) => want.ownCredentials),
    };
  });
}

function parametersOf(document: unknown, nodeId: string): unknown {
  const nodes: unknown[] = isRecord(document) && Array.isArray(document.nodes) ? document.nodes : [];
  return nodes.filter(isRecord).find((node) => node.id === nodeId)?.parameters;
}

/** The apps these gaps are in. */
export function appsRefused({
  triggers,
  steps,
}: Pick<EnvSlotGaps, 'triggers' | 'steps'>): ReadonlySet<string> {
  return new Set(appsOf([...triggers, ...steps]));
}

/** The apps of `document` a promote would refuse if `account` were set for each of them under `environment`. */
export async function appsRefusedWith(
  account: SlotAccount,
  document: unknown,
  environment: NamedEnvironment,
  accounts: RunAsAccounts,
): Promise<ReadonlySet<string>> {
  const place = { name: environment.name, personal: false };
  return appsRefused(
    await envSlotGaps(document, environment, {
      ...accounts,
      resolveSlotConnection: () => Promise.resolve(account),
      environmentPlaceOf: () => Promise.resolve(place),
    }),
  );
}

/** The apps of `document`'s steps whose slot under `environment` holds a one-click (managed) account. */
export async function appsOnOneClick(
  document: unknown,
  environment: NamedEnvironment,
  accounts: Pick<RunAsAccounts, 'resolveSlotConnection'>,
): Promise<ReadonlySet<string>> {
  const managed = new Set<string>();
  for (const app of new Set(stepsRunningAsAccounts(document).map((step) => step.app))) {
    const slot = await accounts.resolveSlotConnection(environment.id, app);
    if (slot?.managed) managed.add(app);
  }
  return managed;
}

/** Refuse to point an environment at a version it cannot run — an app trigger its slot can't serve, or a step its slots can't run. */
export async function assertEnvSlotsCover(
  document: unknown,
  environment: NamedEnvironment,
  accounts: RunAsAccounts,
): Promise<void> {
  const refusal = slotGapsRefusal(await envSlotGaps(document, environment, accounts));
  if (refusal) throw refusal;
}
