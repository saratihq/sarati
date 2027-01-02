import { firesOnSlackMessages, managedAppFor, SLACK_APP_WITH_MESSAGES } from './composio-slack-app';

describe('the Slack app one-click accounts are connected through', () => {
  it('is Composio’s older one, "Legacy", asked for by its id, and only Slack names an app', () => {
    expect(SLACK_APP_WITH_MESSAGES).toBe('ma_aF51zqFNTs79');
    expect(managedAppFor('slack')).toBe(SLACK_APP_WITH_MESSAGES);
    expect(['slackbot', 'gmail', 'github'].map(managedAppFor)).toEqual([undefined, undefined, undefined]);
  });

  it('is the only one these four triggers fire on, by their slug or their type', () => {
    for (const slug of [
      'SLACK_CHANNEL_MESSAGE_RECEIVED',
      'SLACK_DIRECT_MESSAGE_RECEIVED',
      'SLACK_RECEIVE_BOT_MESSAGE',
      'SLACK_RECEIVE_MESSAGE',
    ]) {
      expect(firesOnSlackMessages(slug)).toBe(true);
      expect(firesOnSlackMessages(`slack.${slug.toLowerCase()}`)).toBe(true);
    }
    for (const other of [
      'SLACK_MESSAGE_REACTION_ADDED',
      'slack.slack_message_reaction_added',
      'gmail.gmail_new_gmail_message',
      'other.slack_receive_message',
    ])
      expect(firesOnSlackMessages(other)).toBe(false);
  });
});
