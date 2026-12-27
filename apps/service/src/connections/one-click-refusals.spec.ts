import { oneClickRefusal } from './one-click-refusals';

describe('oneClickRefusal', () => {
  it.each(['slack.send_channel_message', 'slack.send_message', 'slack.schedule_message'])(
    'says that %s posted nothing, and what to do',
    (action) =>
      expect(oneClickRefusal(action, 'not_in_channel')).toEqual({
        message:
          "You aren't in that Slack channel, so nothing was posted. Join it in Slack, then run this again.",
        details: { code: 'refused_by_app', app_code: 'not_in_channel' },
      }),
  );

  it('speaks of no post where the step makes none', () =>
    expect(oneClickRefusal('slack.fetch_conversation_history', 'not_in_channel')?.message).toBe(
      "You aren't in that Slack channel. Join it in Slack, then run this again.",
    ));

  it.each([
    ['slack.send_message', 'channel_not_found'],
    ['discord.send_message', 'not_in_channel'],
    ['slack.send_message', undefined],
  ])('leaves %s with %s in its own words', (action, code) =>
    expect(oneClickRefusal(action, code)).toBeNull(),
  );
});
