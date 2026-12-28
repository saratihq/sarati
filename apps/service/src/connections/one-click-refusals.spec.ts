import { oneClickRefusal } from './one-click-refusals';

describe('oneClickRefusal', () => {
  it.each(['slack.send_channel_message', 'slack.send_message', 'slack.schedule_message'])(
    'says that %s posted nothing, and what to do',
    (action) =>
      expect(oneClickRefusal(action, 'not_in_channel')).toEqual({
        message:
          "The Slack account this step uses isn't in that channel, so nothing was posted. Join the channel with that account, then run this again.",
        details: { code: 'refused_by_app', app_code: 'not_in_channel' },
      }),
  );

  it('speaks of no post where the step makes none', () =>
    expect(oneClickRefusal('slack.fetch_conversation_history', 'not_in_channel')?.message).toBe(
      "The Slack account this step uses isn't in that channel. Join the channel with that account, then run this again.",
    ));

  it('finds the code in a sentence of Composio’s, as a whole word', () => {
    expect(
      oneClickRefusal('slack.send_message', 'Slack API error: not_in_channel. Check the channel.')?.details,
    ).toEqual({ code: 'refused_by_app', app_code: 'not_in_channel' });
    expect(oneClickRefusal('slack.send_message', 'user_not_in_channel_group')).toBeNull();
  });

  it.each([
    ['slack.send_message', 'channel_not_found'],
    ['discord.send_message', 'not_in_channel'],
    ['slack.send_message', undefined],
  ])('leaves %s with %s in its own words', (action, code) =>
    expect(oneClickRefusal(action, code)).toBeNull(),
  );
});
