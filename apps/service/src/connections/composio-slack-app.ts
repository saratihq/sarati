/** The one of Composio's two Slack apps that every Slack event reaches ("Legacy"); the other one, which Slack has approved, isn't sent messages. */
export const SLACK_APP_WITH_MESSAGES = 'ma_aF51zqFNTs79';

/** Composio's triggers for Slack messages: on any other app it sets them up without an error, and they never fire. */
const MESSAGE_TRIGGERS: ReadonlySet<string> = new Set([
  'SLACK_CHANNEL_MESSAGE_RECEIVED',
  'SLACK_DIRECT_MESSAGE_RECEIVED',
  'SLACK_RECEIVE_BOT_MESSAGE',
  'SLACK_RECEIVE_MESSAGE',
]);

/** Why a trigger for Slack messages starts no runs where another app is in use, without its full stop. */
export const NO_SLACK_MESSAGES =
  "The one-click Slack app in use here isn't sent messages, so this trigger starts no runs. Pick another trigger";

/** Why one starts no runs on an account of such an app where a new account would be on the app that is sent messages, without its full stop. */
export const OLD_SLACK_ACCOUNT =
  "This Slack account was connected through an app that isn't sent messages, so this trigger starts no runs. Connect Slack once more and use that account";

/** Whether `trigger`, a Composio slug or the public type made of it, fires on Slack messages. */
export function firesOnSlackMessages(trigger: string): boolean {
  return MESSAGE_TRIGGERS.has(trigger.replace(/^slack\./, '').toUpperCase());
}

/** The app to ask Composio for by its id when `toolkitSlug` is set up; undefined takes the project's default. */
export function managedAppFor(toolkitSlug: string): string | undefined {
  return toolkitSlug === 'slack' ? SLACK_APP_WITH_MESSAGES : undefined;
}
