import { render, supplied, suppliedName, type MailContent } from './letter';

const DAY = new Intl.DateTimeFormat('en-GB', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  timeZone: 'UTC',
});
const TIME = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' });

/** How many emails about one workflow and environment go out a day apart before they are a week apart. */
export const DAILY_FAILURE_EMAILS = 3;

/** What every email about a workflow in trouble says: which one, where, and why the reader gets it. */
export interface AboutWorkflow {
  workflowId: string;
  workflowName: string;
  environment: string;
  /** The workspace the reader owns, when they stand in for a maker who can't be emailed. */
  standsInAt: string | null;
  /** Which email this is about the workflow and environment since they began failing. */
  number: number;
  frontendUrl: string;
}

/** What an email about a failing workflow says; it has no room for the error, which can hold what the run was given. */
export interface WorkflowFailedMail extends AboutWorkflow {
  failures: number;
  firstFailedAt: Date;
  lastFailedAt: Date;
  /** The step the last run failed at, or null when it failed at none or its history is gone. */
  step: string | null;
  /** The last failed run, or null once its history is gone. */
  run: { id: string; keptUntil: Date | null } | null;
}

/** A time as these emails write it. */
export const moment = (at: Date): string => `${DAY.format(at).replace(',', '')}, ${TIME.format(at)} UTC`;

function whenAndWhere(mail: WorkflowFailedMail): string {
  const at = mail.step ? `, at the step “${suppliedName(mail.step)}”` : '';
  return mail.failures === 1
    ? `It happened on ${moment(mail.lastFailedAt)}${at}.`
    : `The first time was ${moment(mail.firstFailedAt)}. The last was ${moment(mail.lastFailedAt)}${at}.`;
}

const runsPage = ({ frontendUrl, workflowId }: AboutWorkflow): string =>
  `${frontendUrl.replace(/\/+$/, '')}/workflows/${workflowId}/runs`;

/** Why the reader gets an email about this workflow, and how often one comes. */
export function whyYou({ standsInAt, number }: AboutWorkflow): string {
  const why = standsInAt
    ? `because you're an owner of “${suppliedName(standsInAt)}”, and whoever made this workflow can't be emailed`
    : 'because you made the workflow';
  return `You get this email ${why}.${number >= DAILY_FAILURE_EMAILS ? '' : ' It comes at most once a day.'}`;
}

/** Where the emails about this workflow are turned off. */
export const turnOffLink = (mail: AboutWorkflow): { label: string; url: string } => ({
  label: 'Turn off emails about this workflow',
  url: `${runsPage(mail)}?focus=failure-emails`,
});

/** The email that says a workflow failed, how often and when, with a button to its last failed run and a link to turn these emails off. */
export function workflowFailedMail(mail: WorkflowFailedMail): MailContent {
  const times = mail.failures === 1 ? '' : ` ${mail.failures} times`;
  const title = (as: (text: string) => string): string =>
    `“${as(mail.workflowName) || 'A workflow'}” failed${times} in ${as(mail.environment)}`;
  const runs = runsPage(mail);
  const weekly = mail.number >= DAILY_FAILURE_EMAILS;
  return render(
    {
      subject: title(supplied),
      heading: title(suppliedName),
      paragraphs: [
        whenAndWhere(mail),
        ...(mail.run?.keptUntil ? [`This run is kept until ${moment(mail.run.keptUntil)}.`] : []),
        ...(weekly ? ["While it keeps failing, we'll email you once a week."] : []),
      ],
      action: mail.run
        ? {
            label: mail.failures === 1 ? 'See the failed run' : 'See the last failed run',
            url: `${runs}?run=${encodeURIComponent(mail.run.id)}`,
          }
        : { label: 'See its runs', url: runs },
      note: whyYou(mail),
      noteLink: turnOffLink(mail),
    },
    mail.frontendUrl,
  );
}
