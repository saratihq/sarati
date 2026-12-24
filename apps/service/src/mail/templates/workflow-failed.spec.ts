import { workflowFailedMail, type WorkflowFailedMail } from './workflow-failed';

const RUNS = 'https://sarati.example.com/workflows/w1/runs';
const FAILED: WorkflowFailedMail = {
  workflowId: 'w1',
  workflowName: 'Send invoices',
  environment: 'production',
  failures: 1,
  firstFailedAt: new Date('2026-12-22T14:03:20Z'),
  lastFailedAt: new Date('2026-12-22T14:03:20Z'),
  step: 'Create invoice',
  run: { id: 'run 1', keptUntil: null },
  standsInAt: null,
  number: 1,
  frontendUrl: 'https://sarati.example.com/',
};

const lines = (mail: Partial<WorkflowFailedMail>): string[] =>
  workflowFailedMail({ ...FAILED, ...mail })
    .text.split('\n')
    .filter(Boolean);

describe('the email about a failed workflow', () => {
  it('says which workflow failed, where, when and at which step, and leads to the run', () => {
    expect(workflowFailedMail(FAILED).subject).toBe('“Send invoices” failed in production');
    expect(lines({})).toEqual([
      '“Send invoices” failed in production',
      'It happened on Tuesday 22 December, 14:03 UTC, at the step “Create invoice”.',
      `See the failed run: ${RUNS}?run=run%201`,
      'You get this email because you made the workflow. It comes at most once a day.',
      `Turn off emails about this workflow: ${RUNS}?focus=failure-emails`,
      '— Sent by Sarati at sarati.example.com',
    ]);
  });

  it('says how often since it began failing, naming the step of the last time only', () => {
    const again = { failures: 12, lastFailedAt: new Date('2026-12-23T06:00:00Z') };
    expect(lines(again).slice(0, 3)).toEqual([
      '“Send invoices” failed 12 times in production',
      'The first time was Tuesday 22 December, 14:03 UTC. The last was Wednesday 23 December, 06:00 UTC, at the step “Create invoice”.',
      `See the last failed run: ${RUNS}?run=run%201`,
    ]);
  });

  it('names no step when none is known, says until when a run is kept, and leads to the list once it is gone', () => {
    expect(lines({ step: null })[1]).toBe('It happened on Tuesday 22 December, 14:03 UTC.');
    expect(lines({ run: { id: 'r', keptUntil: new Date('2026-12-23T14:03:20Z') } })[2]).toBe(
      'This run is kept until Wednesday 23 December, 14:03 UTC.',
    );
    expect(lines({ run: null })[2]).toBe(`See its runs: ${RUNS}`);
  });

  it('from the third on says it comes once a week, and to an owner standing in why it comes to them', () => {
    expect(lines({ number: 2 }).join()).toContain('It comes at most once a day.');
    const third = lines({ number: 3, standsInAt: 'Acme' });
    expect(third[2]).toBe("While it keeps failing, we'll email you once a week.");
    expect(third).toContain(
      "You get this email because you're an owner of “Acme”, and whoever made this workflow can't be emailed.",
    );
  });

  it('shows names as names: escaped, on one line and no link, in the subject as they were typed', () => {
    const mail = workflowFailedMail({
      ...FAILED,
      workflowName: '<b>evil.com</b>\r\nBcc: x@example.com',
      environment: 'a.dev',
      step: '<img src=x>',
    });
    expect(mail.subject).toBe('“<b>evil.com</b> Bcc: x@example.com” failed in a.dev');
    expect(mail.html).not.toMatch(/<b>|<img/);
    expect(mail.html).toContain('evil.\u200bcom&lt;/b&gt; Bcc: x@\u200bexample.\u200bcom');
    expect(mail.text).toContain('failed in a.\u200bdev');
    const links = [...mail.html.matchAll(/https?:\/\/[^"<\s]+/g)].map(([url]) => url);
    expect(links.every((url) => url.startsWith(RUNS))).toBe(true);
    expect(workflowFailedMail({ ...FAILED, workflowName: '\u200b ' }).subject).toBe(
      '“A workflow” failed in production',
    );
  });
});
