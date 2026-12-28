import type { EnvironmentPlace } from './environment-place';
import type { KeyTrouble, PastedKey } from './refused-key';

/** What an environment's accounts don't do for what runs there; each app by its name, each step or trigger as the message calls it. */
export type AccountProblem =
  | { kind: 'missing' | 'ended'; apps: readonly string[] }
  | KeyProblem
  | { kind: 'other_app'; apps: readonly string[]; holds?: string }
  | { kind: 'lacks_credential'; apps: readonly string[]; lacks: string; needs: string }
  | {
      kind: 'needs_one_click' | 'needs_own_credentials';
      apps: readonly string[];
      runsOnly: readonly string[];
    };

/** A pasted key that can't be used, which its owner replaces where it is; `answer` is what the app said to it. */
type KeyProblem = { kind: `key_${KeyTrouble}`; apps: readonly string[]; answer?: string };

/** What a held trigger does until its environment has a working account again: `fires` what its app sends, `may_fire` it as Composio pauses some, `polls` nothing, or waits to `move` to the service's new URL or to be `change`d. */
export type WhileHeld = 'fires' | 'may_fire' | 'polls' | 'moves' | 'changes';

const WHERE = 'under Integrations → Environments';
const KEY_WHERE = 'under Integrations';
const NAMED_AT_MOST = 3;

/** The problem of an `app` account that stopped working: its pasted `key`, where that is why. */
export function endedAccount(app: string, key?: PastedKey): AccountProblem {
  return { kind: key?.trouble ? `key_${key.trouble}` : 'ended', apps: [app] };
}

/** THE words for an environment whose accounts can't serve what runs there: what is wrong, what `stops`, and who does what about it. */
export function accountProblemText(
  place: EnvironmentPlace,
  problems: readonly AccountProblem[],
  stops: string,
): string {
  return `${accountProblemFact(place, problems, stops)} ${accountRemedy(place, problems)}`;
}

/** {@link accountProblemText} without who does what about it. */
export function accountProblemFact(
  place: EnvironmentPlace,
  problems: readonly AccountProblem[],
  stops: string,
): string {
  const facts = problems.map((problem) => factOf(place, problem)).join('; ');
  return `${capitalized(facts)}, so ${stops}.`;
}

/** What an environment refuses, as its message's `stops` begins: by name, or by a pronoun where the one problem has just named it. */
export function whoStops(problems: readonly AccountProblem[], names: readonly string[]): string {
  const [only] = problems;
  if (problems.length !== 1 || !only || !('runsOnly' in only)) return named(names);
  return names.length === 1 ? 'it' : 'they';
}

/** What a trigger held while its environment's account isn't active says (constitution #11). */
export function heldTriggerText(
  place: EnvironmentPlace,
  problem: AccountProblem,
  meanwhile: WhileHeld,
): string {
  const effect = heldTriggerEffect(problem, meanwhile);
  const joined =
    meanwhile === 'fires' ? `. ${effect}` : `, so ${effect.charAt(0).toLowerCase()}${effect.slice(1)}`;
  return `${capitalized(factOf(place, problem))}${joined} ${accountRemedy(place, [problem])}`;
}

/** What a held trigger does meanwhile. */
export function heldTriggerEffect({ apps: [app = 'its app'] }: AccountProblem, meanwhile: WhileHeld): string {
  const effects: Record<WhileHeld, string> = {
    fires: `New events still start runs, but Sarati can't change this trigger until that is fixed.`,
    may_fire: `New events may not start runs.`,
    polls: `This trigger starts no runs.`,
    moves: `This trigger's move to Sarati's new address waits. What ${app} sends to the old one still starts runs while that address works.`,
    changes: `A change to this trigger waits, and the trigger starts no runs meanwhile.`,
  };
  return effects[meanwhile];
}

/** Who puts it right, and how: a pasted key's owner replaces it; else only a workspace's owners and admins fill an environment, and only with an account of their own. */
export function accountRemedy(place: EnvironmentPlace, problems: readonly AccountProblem[]): string {
  const keys = problems.filter(isOfKey);
  const others = problems.filter((problem) => !isOfKey(problem));
  const remedies = others.length > 0 ? [accountsRemedy(place, others, keys.length > 0)] : [];
  if (keys.length > 0) remedies.push(keysRemedy(place, [...new Set(keys.flatMap(({ apps }) => apps))]));
  return remedies.join(' ');
}

function isOfKey(problem: AccountProblem): problem is KeyProblem {
  return problem.kind === 'key_refused' || problem.kind === 'key_unreadable';
}

function keysRemedy(place: EnvironmentPlace, apps: readonly string[]): string {
  const [key, owner, replaces] =
    apps.length === 1 ? ['key', 'owner', 'replaces it'] : ['keys', 'owners', 'replace them'];
  const keys = `the ${listed(apps, 'and')} ${key}`;
  return place.personal
    ? `Replace ${keys} ${KEY_WHERE}.`
    : `The ${owner} of ${keys} ${replaces} ${KEY_WHERE}.`;
}

// `amongKeys`: said beside a key's remedy, so it names the apps it is for.
function accountsRemedy(
  place: EnvironmentPlace,
  problems: readonly AccountProblem[],
  amongKeys: boolean,
): string {
  const does = (verb: string) => (place.personal ? verb : `${verb}s`);
  const own = place.personal ? 'yours' : 'their own';
  const what = amongKeys
    ? `${does('pick')} an account of ${own} for ${listed([...new Set(problems.flatMap(({ apps }) => apps))], 'and')}`
    : remedyOf(problems, does, own);
  const act = `${what} ${WHERE}.`;
  return place.personal ? capitalized(act) : `An owner or admin of the workspace ${act}`;
}

function named(names: readonly string[]): string {
  const more = names.length - NAMED_AT_MOST;
  return more > 0 ? `${names.slice(0, NAMED_AT_MOST).join(', ')} and ${more} more` : listed(names, 'and');
}

function listed(items: readonly string[], conjunction: 'and' | 'or'): string {
  return items.length < 2
    ? items.join('')
    : `${items.slice(0, -1).join(', ')} ${conjunction} ${items.at(-1)}`;
}

function factOf({ name }: EnvironmentPlace, problem: AccountProblem): string {
  const { apps } = problem;
  const one = apps.length === 1;
  const accounts = `the ${listed(apps, 'and')} ${one ? 'account' : 'accounts'} for ${name}`;
  switch (problem.kind) {
    case 'missing':
      return `${name} has no ${listed(apps, 'or')} account yet`;
    case 'key_refused':
      return `${listed(apps, 'and')} refused the ${one ? 'key of the account' : 'keys of the accounts'} for ${name}${
        problem.answer ? ` (${problem.answer})` : ''
      }`;
    case 'key_unreadable':
      return `the ${one ? 'key' : 'keys'} of ${accounts} can no longer be read`;
    case 'ended':
      return `${accounts} no longer ${one ? 'works' : 'work'}`;
    case 'other_app':
      return `${accounts} ${one ? 'is' : 'are'} for ${problem.holds ?? (one ? 'another app' : 'other apps')}`;
    case 'lacks_credential':
      return `${accounts} ${problem.lacks}`;
    case 'needs_one_click':
      return `${accounts} ${one ? 'uses its' : 'use their'} own credentials, and ${named(problem.runsOnly)} ${
        problem.runsOnly.length === 1 ? 'runs' : 'run'
      } only on a one-click (managed) one`;
    case 'needs_own_credentials':
      return `${accounts} ${one ? 'is' : 'are'} one-click (managed), and ${named(problem.runsOnly)} ${
        problem.runsOnly.length === 1 ? 'runs only on one that uses its' : 'run only on ones that use their'
      } own credentials`;
  }
}

function remedyOf(problems: readonly AccountProblem[], does: (verb: string) => string, own: string): string {
  const [only] = problems;
  const [app = ''] = only?.apps ?? [];
  if (problems.every((problem) => problem.kind === 'ended')) {
    return only?.apps.length === 1
      ? `${does('connect')} ${app} again and ${does('pick')} that account`
      : `${does('connect')} them again and ${does('pick')} those accounts`;
  }
  if (problems.length > 1 || only?.apps.length !== 1) return `${does('pick')} one of ${own} for each`;
  switch (only.kind) {
    case 'lacks_credential':
      return `${does('connect')} ${app} again with ${only.needs} and ${does('pick')} that account`;
    case 'needs_one_click':
      return `${does('pick')} a one-click ${app} account of ${own}`;
    case 'needs_own_credentials':
      return `${does('pick')} ${anAccount(app)} of ${own} that uses its own credentials`;
    case 'other_app':
      return `${does('pick')} ${anAccount(app)} of ${own}`;
    default:
      return `${does('pick')} one of ${own}`;
  }
}

/** An app's account, with the article its name takes. */
export function anAccount(app: string): string {
  return `${/^[aeiou]/i.test(app) ? 'an' : 'a'} ${app} account`;
}

function capitalized(sentence: string): string {
  return sentence.startsWith('the ')
    ? `T${sentence.slice(1)}`
    : sentence.replace(/^(connect|pick) /, upperFirst);
}

function upperFirst(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}
