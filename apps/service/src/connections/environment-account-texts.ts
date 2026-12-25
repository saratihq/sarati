import type { EnvironmentPlace } from './environment-place';

/** What an environment's accounts don't do for what runs there; each app by its name, each step or trigger as the message calls it. */
export type AccountProblem =
  | { kind: 'missing' | 'ended'; apps: readonly string[] }
  | { kind: 'other_app'; apps: readonly string[]; holds?: string }
  | { kind: 'lacks_credential'; apps: readonly string[]; lacks: string; needs: string }
  | {
      kind: 'needs_one_click' | 'needs_own_credentials';
      apps: readonly string[];
      runsOnly: readonly string[];
    };

/** What a held trigger does until its environment has a working account again: `fires` what its app sends, `may_fire` it as Composio pauses some, `polls` nothing, or waits to `move` to the service's new URL or to be `change`d. */
export type WhileHeld = 'fires' | 'may_fire' | 'polls' | 'moves' | 'changes';

const WHERE = 'under Integrations → Environments';
const NAMED_AT_MOST = 3;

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
export function heldTriggerText(place: EnvironmentPlace, app: string, meanwhile: WhileHeld): string {
  const ended: AccountProblem = { kind: 'ended', apps: [app] };
  const effect: Record<WhileHeld, string> = {
    fires: `. New events still start runs, but Sarati can't change this trigger until that is fixed`,
    may_fire: `, so new events may not start runs`,
    polls: `, so this trigger starts no runs`,
    moves: `, so this trigger's move to Sarati's new address waits. What ${app} sends to the old one still starts runs while that address works`,
    changes: `, so a change to this trigger waits, and the trigger starts no runs meanwhile`,
  };
  return `${capitalized(factOf(place, ended))}${effect[meanwhile]}. ${accountRemedy(place, [ended])}`;
}

/** Who puts it right, and how: only a workspace's owners and admins fill an environment, and only with an account of their own. */
export function accountRemedy(place: EnvironmentPlace, problems: readonly AccountProblem[]): string {
  const does = (verb: string) => (place.personal ? verb : `${verb}s`);
  const own = place.personal ? 'yours' : 'their own';
  const act = `${remedyOf(problems, does, own)} ${WHERE}.`;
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
  const { apps, kind } = problem;
  if (kind === 'missing') return `${name} has no ${listed(apps, 'or')} account yet`;
  const one = apps.length === 1;
  const accounts = `the ${listed(apps, 'and')} ${one ? 'account' : 'accounts'} for ${name}`;
  switch (kind) {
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
