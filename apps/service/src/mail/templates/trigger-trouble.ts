import { render, supplied, suppliedName, type MailContent } from './letter';
import { DAILY_FAILURE_EMAILS, moment, turnOffLink, whyYou, type AboutWorkflow } from './workflow-failed';

/** What an email says is wrong with a trigger: what puts it right, and since when it hasn't worked, or since at least then. */
export interface TriggerTroubleSaid {
  fix: 'account' | 'key' | 'version' | 'trigger';
  since: string;
  since_at_least: boolean;
}

export interface TriggerTroubleMail extends AboutWorkflow {
  trouble: TriggerTroubleSaid;
  /** How many of its runs failed and when the last did, or null when none has since the last email. */
  failed: { times: number; last: Date } | null;
  /** Whether it has another trigger there, which only a workflow saved over the API can. */
  hasOtherTrigger: boolean;
  /** Whether its workspace is a team's, where not everybody may assign an account. */
  inTeam: boolean;
}

function wayOut({ trouble: { fix }, environment, inTeam }: TriggerTroubleMail): string {
  if (fix === 'account')
    return `${inTeam ? 'An owner or admin can assign' : 'Assign'} a working account to ${suppliedName(environment)}, under Integrations → Environments.`;
  if (fix === 'key')
    return `Its app refuses the key of the account it uses. ${inTeam ? "The key's owner can replace it" : 'Replace the key'} under Integrations.`;
  if (fix === 'version') return 'Publish a version that can run.';
  return 'Open the workflow. Its Trigger card says what is wrong.';
}

// Says how a run could fail there at all while the trigger starts none.
function failedToo({ times, last }: { times: number; last: Date }, hasOtherTrigger: boolean): string {
  const how = hasOtherTrigger ? 'started earlier or in another way' : 'started earlier';
  return times === 1
    ? `One of its runs also failed, on ${moment(last)}. It was ${how}.`
    : `${times} of its runs also failed, the last on ${moment(last)}. They were ${how}.`;
}

/** The email that says a workflow's trigger stopped working, since when and what puts it right, with a button to its Trigger card; never the error, which can hold what the app answered. */
export function triggerTroubleMail(mail: TriggerTroubleMail): MailContent {
  const { trouble, failed } = mail;
  const title = (as: (text: string) => string): string =>
    `The trigger of “${as(mail.workflowName) || 'A workflow'}” isn't working in ${as(mail.environment)}`;
  const since = `${trouble.since_at_least ? 'at least ' : ''}${moment(new Date(trouble.since))}`;
  const weekly = mail.number >= DAILY_FAILURE_EMAILS;
  return render(
    {
      subject: title(supplied),
      heading: title(suppliedName),
      paragraphs: [
        `It has not worked since ${since}. Until it does, it starts no runs there.`,
        wayOut(mail),
        ...(failed ? [failedToo(failed, mail.hasOtherTrigger)] : []),
        ...(weekly ? ["While it isn't working, we'll email you once a week."] : []),
      ],
      action: {
        label: "See what's wrong",
        url: `${mail.frontendUrl.replace(/\/+$/, '')}/workflows/${mail.workflowId}/overview?focus=trigger`,
      },
      note: whyYou(mail),
      noteLink: turnOffLink(mail),
    },
    mail.frontendUrl,
  );
}
