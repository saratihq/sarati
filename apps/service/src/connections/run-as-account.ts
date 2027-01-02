import { DomainError } from '../common/domain-error';
import { isRecord } from '../common/json-util';
import { isTriggerNode } from '../compiler/compile-ir';
import { agentModelProvider } from '../compiler/compile-ir-dag';
import {
  actionNeedsAccount,
  actionNeedsManagedAccount,
  validatedAppSlug,
} from '../providers/sdk-actions.registry';
import { AGENT_PROVIDER_LABEL, type AgentProvider } from '../runtime/agent';
import { holdsAccountsBack, type DryRun } from '../runtime/dry-run';
import { appName } from './app-name';
import {
  type AccountProblem,
  accountProblemText,
  anAccount,
  endedAccount,
  whoStops,
} from './environment-account-texts';
import type { EnvironmentPlace } from './environment-place';
import { type KeyTrouble, type PastedKey, type RefusedKeyMark, refusedKeyMark } from './refused-key';

/** Where a run is: an `environmentId` (or the legacy NAME + `orgId`) is an environment run; none is a Default run. */
export interface RunAsWhere {
  environment?: string | null;
  environmentId?: string | null;
  orgId?: string | null;
}

/** Who runs, and where: a Default run runs as `externalUserId`. */
export interface RunAsScope extends RunAsWhere {
  externalUserId: string;
  /** The run's own; a check that predicts a run gives none. */
  dryRun?: DryRun;
}

/** A step as the rule sees it. */
export interface RunAsStep {
  /** The name a person knows the step by. */
  name: string;
  /** The app whose account it runs as. */
  app: string;
  /** How a message writes the app; its {@link appName} when absent. */
  label?: string;
  /** The account chosen on the step, if any. */
  connectionId: string | null;
  /** Where an account for it is connected, when "connect one" alone wouldn't say. */
  connectHint?: string;
  /** It runs only on a one-click (managed) account (see {@link actionNeedsManagedAccount}). */
  managedOnly?: boolean;
}

/** A step or trigger as the slot rule sees it. */
export interface SlotStep extends RunAsStep {
  /** It runs only on an account that uses its own credentials: a trigger on the SDK's direct rail. */
  ownCredentialsOnly?: boolean;
  /** It is a trigger, whose refusal is read on its own card, so the words don't name it. */
  isTrigger?: boolean;
}

/** A pool connection and the user who owns it — the step runs AS that user. */
export interface OwnedConnection {
  id: string;
  ownerUserId: string;
}

/** One of the runner's own connections: the app it is for, its status, and whether it is one-click (managed). */
export interface OwnAccount {
  provider: string;
  status: string;
  managed: boolean;
  /** Set of one made with a pasted key. */
  key?: PastedKey;
}

/** An environment slot's account and its owner — it runs only while it serves the step and is `active`. */
export interface SlotAccount extends OwnedConnection, OwnAccount {}

/** One of the runner's personal accounts: its id, the app it is for, and whether it is one-click (managed). */
export interface ServingAccount {
  id: string;
  provider: string;
  managed: boolean;
  /** Set of one made with a pasted key; one in trouble serves nothing until that is replaced. */
  key?: PastedKey;
}

/** The connection-store slice the rule reads — structural, so this module imports no service. */
export interface RunAsAccounts {
  resolveSlotConnection(environmentId: string, app: string): Promise<SlotAccount | null>;
  resolveClusterConnection(orgId: string, environment: string, app: string): Promise<SlotAccount | null>;
  environmentPlaceOf(environmentId: string): Promise<EnvironmentPlace | null>;
  /** Those of `connectionIds` that are `userId`'s connections, by id, in one read; an id that isn't theirs is absent. */
  ownConnections(userId: string, connectionIds: readonly string[]): Promise<ReadonlyMap<string, OwnAccount>>;
  /** The user's personal accounts that serve any of `apps` (see {@link providersServing}), newest first, in one read: the active ones, and those whose pasted key is all that stops them. */
  accountsServing(userId: string, apps: readonly string[]): Promise<ServingAccount[]>;
}

/** Why a step has no account to run as: the `_slot` ones under an environment, the rest on Default. */
export type RunAsRefusalReason =
  | 'empty_slot'
  | 'wrong_app_slot'
  | 'needs_managed_slot'
  | 'needs_own_credentials_slot'
  | 'inactive_slot'
  | 'inactive'
  | 'needs_managed'
  | 'none'
  | 'several'
  | 'stale'
  | 'wrong_app';

/** The refusals of an environment run — its slot, never the runner, decides. */
export type SlotRefusalReason = Extract<
  RunAsRefusalReason,
  'empty_slot' | 'wrong_app_slot' | 'needs_managed_slot' | 'needs_own_credentials_slot' | 'inactive_slot'
>;

/** The account a step runs as, or why it can't run. */
export type RunAsDecision =
  | { kind: 'account'; connectionId: string; ownerUserId: string; via: 'slot' | 'chosen' | 'only' }
  | {
      kind: 'refused';
      reason: RunAsRefusalReason;
      status: 422 | 428;
      message: string;
      /** The pasted key whose replacement puts it right. */
      refusedKey?: RefusedKeyMark;
    };

/** Why a step can't run. */
export type RunAsRefusal = Extract<RunAsDecision, { kind: 'refused' }>;

/** THE app-matching rule: the providers whose accounts serve `app` — itself and each family it belongs to (`zoho` serves `zoho-crm`). */
export function providersServing(app: string): string[] {
  const providers = [app];
  for (let dash = app.indexOf('-'); dash > 0; dash = app.indexOf('-', dash + 1)) {
    providers.push(app.slice(0, dash));
  }
  return providers;
}

/** Extract a checkpoint-safe `{ connectionId }` reference — the account chosen on a step — or null. */
export function connectionIdOf(auth: unknown): string | null {
  const id = isRecord(auth) ? auth.connectionId : undefined;
  return typeof id === 'string' && id !== '' ? id : null;
}

/** A credential handed to a step itself (a raw plan's `auth`), not an account: a rail runs on it as handed, outside the rule, never swapped for one. */
export function isInlineCredential(auth: unknown): boolean {
  if (typeof auth === 'string') return auth !== '';
  return isRecord(auth) && !('connectionId' in auth) && Object.keys(auth).length > 0;
}

/** THE decision of which account a step runs as (constitution #18), asked by every in-process rail and every check that predicts a run. */
export async function decideRunAs(
  step: RunAsStep,
  scope: RunAsScope,
  accounts: RunAsAccounts,
): Promise<RunAsDecision> {
  // A rail holds such a step back before it asks; one that asks all the same is given no account.
  if (holdsAccountsBack(scope.dryRun)) {
    throw new DomainError(`Step "${step.name}" may not use an account in this dry run`, 403);
  }
  const placeOf = async () => (await environmentPlaced(scope, accounts)) ?? unnamedPlace(scope);
  if (scope.environmentId) {
    return decideBySlot(step, await accounts.resolveSlotConnection(scope.environmentId, step.app), placeOf);
  }
  if (scope.environment && scope.orgId) {
    const slot = await accounts.resolveClusterConnection(scope.orgId, scope.environment, step.app);
    return decideBySlot(step, slot, placeOf);
  }
  return forRunner(step, scope.externalUserId, accounts);
}

function runsAsRunner(scope: RunAsWhere): boolean {
  return !scope.environmentId && !(scope.environment && scope.orgId);
}

// The environment a run is under, by its current name (a run records the one it had at dispatch); null on Default.
async function environmentPlaced(
  where: RunAsWhere,
  accounts: Pick<RunAsAccounts, 'environmentPlaceOf'>,
): Promise<EnvironmentPlace | null> {
  if (where.environmentId) {
    return (await accounts.environmentPlaceOf(where.environmentId)) ?? unnamedPlace(where);
  }
  return where.environment && where.orgId ? unnamedPlace(where) : null;
}

// One known only by what the run recorded: a deleted one, or a legacy cluster's, which a personal org has none of.
function unnamedPlace(where: RunAsWhere): EnvironmentPlace {
  return { name: where.environment ?? 'This environment', personal: false };
}

/** {@link decideRunAs}, throwing the refusal a run fails with. */
export async function resolveRunAs(
  step: RunAsStep,
  scope: RunAsScope,
  accounts: RunAsAccounts,
): Promise<OwnedConnection> {
  const decision = await decideRunAs(step, scope, accounts);
  if (decision.kind === 'refused') throw refusalError(decision);
  return { id: decision.connectionId, ownerUserId: decision.ownerUserId };
}

function refusalError(refusal: RunAsRefusal): DomainError {
  const { reason, refusedKey } = refusal;
  return new DomainError(refusal.message, refusal.status, {
    reason,
    ...(refusedKey ? { refused_key: refusedKey } : {}),
  });
}

/** An action step as a message names it: its own name, else its action. */
export function actionStep(input: { actionId: string; stepName?: string }): Pick<RunAsStep, 'name' | 'app'> {
  return { name: input.stepName ?? input.actionId, app: validatedAppSlug(input.actionId) ?? input.actionId };
}

/** An AI Agent step's model call as the rule sees it: its provider's account, which is your own credentials. */
export function agentModelStep(
  name: string,
  provider: AgentProvider,
  connectionId: string | null,
): RunAsStep {
  const label = AGENT_PROVIDER_LABEL[provider] ?? provider;
  // The platform Anthropic key is the composer's and is deliberately not consulted, so a Claude refusal says so.
  const composer =
    provider === 'claude'
      ? '. The Anthropic provider key in Settings powers the AI composer only, not agent steps'
      : '';
  return {
    name,
    app: provider,
    label,
    connectionId,
    connectHint: ` under Integrations → "Use your own credentials" → ${label}${composer}`,
  };
}

type NamedStep = Pick<RunAsStep, 'name' | 'app' | 'label'>;

function appOf(step: Pick<RunAsStep, 'app' | 'label'>): string {
  return step.label ?? appName(step.app);
}

/** What a step with no account to run as fails with, on Default or on a rail handed none. */
export function noAccountMessage(step: Pick<RunAsStep, 'name' | 'app' | 'label' | 'connectHint'>): string {
  return `Step "${step.name}" has no ${appOf(step)} account to run as — connect one${step.connectHint ?? ''}`;
}

function staleAccountMessage(step: NamedStep): string {
  const label = appOf(step);
  return `Step "${step.name}" runs as ${anAccount(label)} that no longer exists or isn't yours — pick one of your ${label} accounts on the step`;
}

function inactiveAccountMessage(step: NamedStep): string {
  const label = appOf(step);
  return `Step "${step.name}" runs as ${anAccount(label)} that isn't active — pick another of your ${label} accounts on the step`;
}

// `answer` is what the app said to the key.
function keyTroubleMessage(step: NamedStep, trouble: KeyTrouble, answer?: string): string {
  const label = appOf(step);
  return `Step "${step.name}" runs as ${anAccount(label)} whose key ${keyFact(label, trouble)}${answer ? ` (${answer})` : ''} — replace the key under Integrations, or pick another of your ${label} accounts on the step`;
}

const keyFact = (label: string, trouble: KeyTrouble): string =>
  trouble === 'refused' ? `${label} refused` : 'can no longer be read';

/** An account found not to be active when its credential was asked for, and marked so; its message is for where no step runs. */
export class AccountInactiveError extends DomainError {
  constructor(provider: string) {
    super(
      `This ${appName(provider)} account isn't active — its owner tests it under Integrations once it works again, or reconnects it there`,
      422,
    );
  }
}

/** What a connected credential lacks for its step's sign-in, and what it has to be connected again with. */
export interface CredentialGap {
  lacks: string;
  needs: string;
}

/** An app's answer that it doesn't take the pasted key an account signs in with. */
export interface RefusedAnswer {
  refused: string;
}

/** How an account decided for a step failed its rail: gone, not active, its credential lacks what the step's sign-in needs, or its app refused its key. */
export type LostAccount = 'removed' | 'inactive' | CredentialGap | RefusedAnswer;

/** What a rail reports when the account decided for a step fails it by the time it asks — as the decision words it where the run is. */
export async function lostAccountMessage(
  lost: LostAccount,
  step: NamedStep,
  where: RunAsWhere,
  accounts: Pick<RunAsAccounts, 'environmentPlaceOf'>,
): Promise<string> {
  const place = await environmentPlaced(where, accounts);
  const label = appOf(step);
  if (place === null) {
    if (typeof lost === 'object' && 'refused' in lost)
      return keyTroubleMessage(step, 'refused', lost.refused);
    if (typeof lost === 'object') {
      return `Step "${step.name}" runs as ${anAccount(label)} that ${lost.lacks} — reconnect it with ${lost.needs}, or pick another of your ${label} accounts on the step`;
    }
    return lost === 'removed' ? staleAccountMessage(step) : inactiveAccountMessage(step);
  }
  const apps = [label];
  if (typeof lost === 'object' && 'refused' in lost)
    return refusalText(place, step, { kind: 'key_refused', apps, answer: lost.refused });
  if (typeof lost === 'object') return refusalText(place, step, { kind: 'lacks_credential', apps, ...lost });
  return refusalText(place, step, { kind: lost === 'removed' ? 'missing' : 'ended', apps });
}

/** The slot half of {@link decideRunAs}: whether an environment's account for the step's app, already read, serves it — the rule an app trigger listens by too (#11). */
export async function decideBySlot(
  step: SlotStep,
  slot: SlotAccount | null,
  placeOf: () => Promise<EnvironmentPlace>,
): Promise<RunAsDecision> {
  const unfit = slot ? slotUnfitFor(step, slot) : null;
  if (slot && unfit === null) {
    return { kind: 'account', connectionId: slot.id, ownerUserId: slot.ownerUserId, via: 'slot' };
  }
  return refuseSlot(await placeOf(), step, slot, unfit);
}

type Unfit = 'wrong_app' | 'needs_managed' | 'needs_own_credentials' | 'inactive';

function slotUnfitFor(step: SlotStep, slot: SlotAccount): Unfit | null {
  const unfit = unfitFor(step, slot);
  if (unfit !== null) return unfit;
  if (step.ownCredentialsOnly && slot.managed) return 'needs_own_credentials';
  return slot.status === 'active' ? null : 'inactive';
}

function refuseSlot(
  place: EnvironmentPlace,
  step: SlotStep,
  slot: Pick<SlotAccount, 'id' | 'provider' | 'key'> | null,
  unfit: Unfit | null,
): RunAsRefusal {
  const apps = [appOf(step)];
  const refuse = (reason: SlotRefusalReason, problem: AccountProblem) =>
    slotRefused(reason, refusalText(place, step, problem));
  if (!slot) return refuse('empty_slot', { kind: 'missing', apps });
  switch (unfit) {
    case 'wrong_app':
      return refuse('wrong_app_slot', { kind: 'other_app', apps, holds: appName(slot.provider) });
    case 'needs_managed':
      return refuse('needs_managed_slot', { kind: 'needs_one_click', apps, runsOnly: [calledIn(step)] });
    case 'needs_own_credentials':
      return refuse('needs_own_credentials_slot', {
        kind: 'needs_own_credentials',
        apps,
        runsOnly: [calledIn(step)],
      });
    default:
      return {
        ...refuse('inactive_slot', endedAccount(appOf(step), slot.key)),
        ...refusedKeyOf(slot),
      };
  }
}

function refusedKeyOf({ id, key }: { id: string; key?: PastedKey }): Pick<RunAsRefusal, 'refusedKey'> {
  return key?.trouble ? { refusedKey: refusedKeyMark(id, key.revision, key.trouble) } : {};
}

function calledIn(step: Pick<SlotStep, 'name' | 'isTrigger'>): string {
  return step.isTrigger ? 'this trigger' : `"${step.name}"`;
}

function refusalText(
  place: EnvironmentPlace,
  step: Pick<SlotStep, 'name' | 'isTrigger'>,
  problem: AccountProblem,
): string {
  const who = whoStops([problem], [calledIn(step)]);
  return accountProblemText(
    place,
    [problem],
    `${who} ${step.isTrigger ? 'starts no runs' : "can't run there"}`,
  );
}

function unfitFor(
  step: Pick<RunAsStep, 'app' | 'managedOnly'>,
  account: Pick<OwnAccount, 'provider' | 'managed'>,
): Extract<Unfit, 'wrong_app' | 'needs_managed'> | null {
  if (!providersServing(step.app).includes(account.provider)) return 'wrong_app';
  return step.managedOnly && !account.managed ? 'needs_managed' : null;
}

function slotRefused(reason: SlotRefusalReason, message: string): RunAsRefusal {
  return { kind: 'refused', reason, status: 428, message };
}

async function forRunner(step: RunAsStep, runner: string, accounts: RunAsAccounts): Promise<RunAsDecision> {
  const label = appOf(step);
  if (step.connectionId) {
    const own = (await accounts.ownConnections(runner, [step.connectionId])).get(step.connectionId) ?? null;
    if (own === null) return refused('stale', staleAccountMessage(step));
    const unfit = unfitFor(step, own);
    if (unfit === 'wrong_app') {
      return refused(
        'wrong_app',
        `Step "${step.name}" runs as an account for ${appName(own.provider)}, not ${label} — pick one of your ${label} accounts on the step`,
      );
    }
    if (unfit === 'needs_managed') {
      return refused(
        'needs_managed',
        `Step "${step.name}" runs as an account that uses its own credentials, and it runs only on a one-click (managed) ${label} account — pick one on the step, or connect one under Integrations`,
      );
    }
    if (own.status !== 'active') {
      const message = own.key?.trouble
        ? keyTroubleMessage(step, own.key.trouble)
        : inactiveAccountMessage(step);
      return { ...refused('inactive', message), ...refusedKeyOf({ id: step.connectionId, key: own.key }) };
    }
    return { kind: 'account', connectionId: step.connectionId, ownerUserId: runner, via: 'chosen' };
  }
  const managedOnly = step.managedOnly === true;
  const serving = await accounts.accountsServing(runner, [step.app]);
  const candidates = fitting(serving, step);
  const [only] = candidates;
  if (candidates.length === 1 && only) {
    return { kind: 'account', connectionId: only, ownerUserId: runner, via: 'only' };
  }
  const stopped = serving.find((account) => account.key?.trouble && unfitFor(step, account) === null);
  if (candidates.length === 0 && stopped?.key?.trouble) {
    const fact =
      stopped.key.trouble === 'refused'
        ? `${label} refused the key of yours`
        : 'the key of yours can no longer be read';
    return {
      ...refused(
        'none',
        `Step "${step.name}" has no ${label} account to run as, because ${fact} — replace it under Integrations`,
      ),
      ...refusedKeyOf(stopped),
    };
  }
  if (candidates.length === 0) {
    return refused(
      'none',
      managedOnly
        ? `Step "${step.name}" runs only on a one-click (managed) ${label} account, and you have none — connect one under Integrations`
        : noAccountMessage(step),
    );
  }
  const kind = managedOnly ? 'one-click ' : '';
  return refused(
    'several',
    `Step "${step.name}" has no ${label} account chosen and you have ${candidates.length} active ${kind}${label} accounts — pick one on the step`,
  );
}

function refused(reason: Exclude<RunAsRefusalReason, SlotRefusalReason>, message: string): RunAsRefusal {
  return { kind: 'refused', reason, status: 422, message };
}

function fitting(serving: readonly ServingAccount[], step: Pick<RunAsStep, 'app' | 'managedOnly'>): string[] {
  return serving
    .filter((account) => !account.key?.trouble && unfitFor(step, account) === null)
    .map((account) => account.id);
}

/** A step of a document that runs as an account. */
export interface DocumentStep extends RunAsStep {
  nodeId: string;
}

/** Every step of a document that runs as an account: its catalog actions needing one and its AI Agents' models (a trigger's is its activation's). */
export function stepsRunningAsAccounts(document: unknown): DocumentStep[] {
  const nodes = isRecord(document) && Array.isArray(document.nodes) ? document.nodes : [];
  return nodes.flatMap((node): DocumentStep[] => {
    if (!isRecord(node) || typeof node.id !== 'string' || typeof node.node_type !== 'string') return [];
    const metadata = isRecord(node.metadata) ? node.metadata : undefined;
    if (isTriggerNode({ node_type: node.node_type, ...(metadata ? { metadata } : {}) })) return [];
    const name = typeof node.name === 'string' && node.name !== '' ? node.name : node.id;
    const connectionId = connectionIdOf(node.parameters);
    const provider = agentModelProvider({ node_type: node.node_type, parameters: node.parameters });
    if (provider) return [{ nodeId: node.id, ...agentModelStep(name, provider, connectionId) }];
    const app = validatedAppSlug(node.node_type);
    if (!app || !actionNeedsAccount(node.node_type)) return [];
    const managedOnly = actionNeedsManagedAccount(node.node_type);
    return [{ nodeId: node.id, name, app, connectionId, ...(managedOnly ? { managedOnly } : {}) }];
  });
}

/** One step's predicted account, as a check reports it. */
export interface StepRunAs {
  node_id: string;
  node_name: string;
  app: string;
  /** It runs only on a one-click (managed) account. */
  managed_only: boolean;
  decision: RunAsDecision;
}

/** The rule's dry run over a whole document: what each step would run as, for this runner and environment. */
export async function planRunAs(
  document: unknown,
  scope: RunAsScope,
  accounts: RunAsAccounts,
): Promise<StepRunAs[]> {
  const memo = memoized(accounts);
  const steps = stepsRunningAsAccounts(document);
  if (runsAsRunner(scope)) {
    await Promise.all([
      memo.ownConnections(
        scope.externalUserId,
        steps.flatMap((step) => step.connectionId ?? []),
      ),
      memo.accountsServing(
        scope.externalUserId,
        steps.map((step) => step.app),
      ),
    ]);
  }
  return Promise.all(
    steps.map(async (step) => ({
      node_id: step.nodeId,
      node_name: step.name,
      app: step.app,
      managed_only: step.managedOnly === true,
      decision: await decideRunAs(step, scope, memo),
    })),
  );
}

/** One step of a runner's Default plan, with the accounts a pick on it may offer. */
export interface StepRunAsOffer extends StepRunAs {
  /** The runner's active accounts that can run the step, newest first. */
  offered: string[];
}

/** {@link planRunAs} for a Default run, plus what each step's pick may offer — every lookup made once for both. */
export async function planForRunner(
  document: unknown,
  runner: string,
  accounts: RunAsAccounts,
): Promise<StepRunAsOffer[]> {
  const memo = memoized(accounts);
  const plan = await planRunAs(document, { externalUserId: runner }, memo);
  return Promise.all(
    plan.map(async (step) => ({
      ...step,
      offered: fitting(await memo.accountsServing(runner, [step.app]), {
        app: step.app,
        managedOnly: step.managed_only,
      }),
    })),
  );
}

// Each lookup runs once per dry run; the chosen accounts are read in one query and the serving ones in one more (#18).
function memoized(accounts: RunAsAccounts): RunAsAccounts {
  const cache = new Map<string, Promise<unknown>>();
  const serving = new Map<string, { apps: ReadonlySet<string>; read: Promise<ServingAccount[]> }>();
  const once = <T>(key: string, load: () => Promise<T>): Promise<T> => {
    let hit = cache.get(key) as Promise<T> | undefined;
    if (!hit) {
      hit = load();
      cache.set(key, hit);
    }
    return hit;
  };
  return {
    resolveSlotConnection: (environmentId, app) =>
      once(`slot:${environmentId}:${app}`, () => accounts.resolveSlotConnection(environmentId, app)),
    resolveClusterConnection: (orgId, environment, app) =>
      once(`cluster:${orgId}:${environment}:${app}`, () =>
        accounts.resolveClusterConnection(orgId, environment, app),
      ),
    environmentPlaceOf: (environmentId) =>
      once(`env:${environmentId}`, () => accounts.environmentPlaceOf(environmentId)),
    ownConnections: async (userId, connectionIds) => {
      const key = (id: string) => `own:${userId}:${id}`;
      const unread = [...new Set(connectionIds)].filter((id) => !cache.has(key(id)));
      if (unread.length > 0) {
        const read = accounts.ownConnections(userId, unread);
        for (const id of unread) {
          cache.set(
            key(id),
            read.then((found) => found.get(id) ?? null),
          );
        }
      }
      const found = await Promise.all(
        connectionIds.map(async (id) => [id, (await cache.get(key(id))) as OwnAccount | null] as const),
      );
      return new Map(found.flatMap(([id, own]) => (own ? [[id, own] as const] : [])));
    },
    accountsServing: (userId, apps) => {
      if (apps.length === 0) return Promise.resolve([]);
      const held = serving.get(userId);
      if (held && apps.every((app) => held.apps.has(app))) return held.read;
      const read = accounts.accountsServing(userId, [...new Set(apps)]);
      serving.set(userId, { apps: new Set(apps), read });
      return read;
    },
  };
}
