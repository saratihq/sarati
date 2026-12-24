import {
  type AccountProblem,
  accountProblemText,
  heldTriggerText,
  type WhileHeld,
} from './environment-account-texts';

const team = { name: 'production', personal: false };
const personal = { name: 'production', personal: true };
const stops = 'this trigger starts no runs';

describe('what an environment’s accounts can’t serve, in words', () => {
  it.each<[string, AccountProblem[], string, string, string]>([
    [
      'an account that no longer works',
      [{ kind: 'ended', apps: ['Slack'] }],
      'The Slack account for production no longer works, so this trigger starts no runs.',
      'connects Slack again and picks that account',
      'Connect Slack again and pick that account',
    ],
    [
      'no account',
      [{ kind: 'missing', apps: ['Slack'] }],
      'production has no Slack account yet, so this trigger starts no runs.',
      'picks one of their own',
      'Pick one of yours',
    ],
    [
      'an account for another app',
      [{ kind: 'other_app', apps: ['Asana'], holds: 'Slack' }],
      'The Asana account for production is for Slack, so this trigger starts no runs.',
      'picks an Asana account of their own',
      'Pick an Asana account of yours',
    ],
    [
      'an account without the credential its sign-in needs',
      [{ kind: 'lacks_credential', apps: ['Gmail'], lacks: 'has no API key or token', needs: 'one' }],
      'The Gmail account for production has no API key or token, so this trigger starts no runs.',
      'connects Gmail again with one and picks that account',
      'Connect Gmail again with one and pick that account',
    ],
    [
      'an account of the wrong kind',
      [{ kind: 'needs_own_credentials', apps: ['Stripe'], runsOnly: ['"Sign-up"'] }],
      'The Stripe account for production is one-click (managed), and "Sign-up" runs only on one that uses its own credentials, so this trigger starts no runs.',
      'picks a Stripe account of their own that uses its own credentials',
      'Pick a Stripe account of yours that uses its own credentials',
    ],
    [
      'two accounts that no longer work',
      [{ kind: 'ended', apps: ['Gmail', 'Slack'] }],
      'The Gmail and Slack accounts for production no longer work, so this trigger starts no runs.',
      'connects them again and picks those accounts',
      'Connect them again and pick those accounts',
    ],
    [
      'one that is missing and one that no longer works',
      [
        { kind: 'missing', apps: ['Claude'] },
        { kind: 'ended', apps: ['Gmail'] },
      ],
      'production has no Claude account yet; the Gmail account for production no longer works, so this trigger starts no runs.',
      'picks one of their own for each',
      'Pick one of yours for each',
    ],
  ])('names %s, then who puts it right', (_name, problems, fact, theirs, yours) => {
    const where = 'under Integrations → Environments.';
    expect(accountProblemText(team, problems, stops)).toBe(
      `${fact} An owner or admin of the workspace ${theirs} ${where}`,
    );
    expect(accountProblemText(personal, problems, stops)).toBe(`${fact} ${yours} ${where}`);
  });

  it.each<[WhileHeld, string]>([
    [
      'fires',
      "The Stripe account for production no longer works. New events still start runs, but Sarati can't change this trigger until that is fixed.",
    ],
    ['may_fire', 'The Stripe account for production no longer works, so new events may not start runs.'],
    ['polls', 'The Stripe account for production no longer works, so this trigger starts no runs.'],
    [
      'moves',
      "The Stripe account for production no longer works, so this trigger's move to Sarati's new address waits. What Stripe sends to the old one still starts runs while that address works.",
    ],
    [
      'changes',
      'The Stripe account for production no longer works, so a change to this trigger waits, and the trigger starts no runs meanwhile.',
    ],
  ])('says what a held trigger does meanwhile (%s)', (meanwhile, says) => {
    expect(heldTriggerText(team, 'Stripe', meanwhile)).toBe(
      `${says} An owner or admin of the workspace connects Stripe again and picks that account under Integrations → Environments.`,
    );
    expect(heldTriggerText(personal, 'Stripe', meanwhile)).toBe(
      `${says} Connect Stripe again and pick that account under Integrations → Environments.`,
    );
  });
});
