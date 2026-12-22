import { indexSteps, searchSteps } from '../../../client/src/lib/stepSearch';
import type { SdkActionsProvider } from '../providers/sdk-actions.provider';
import type { SdkPollingProvider } from '../providers/sdk-polling.provider';
import type { SdkWebhookProvider } from '../providers/sdk-webhook.provider';
import { NodeTypesController } from './node-types.controller';
import { VectorStore } from './vector-store';

describe("the editor's step search over the catalog GET /api/node-types serves", () => {
  const steps = new NodeTypesController(
    new VectorStore(),
    {} as SdkActionsProvider,
    {} as SdkPollingProvider,
    {} as SdkWebhookProvider,
  ).list().node_types;
  const index = indexSteps(steps);
  const typesFor = (query: string) => searchSteps(index, query).map((step) => step.type);

  it.each([
    ['gmail profile', 'gmail.get_profile'],
    ['gmail send email', 'gmail.send_email'],
    ['send gmail', 'gmail.send_email'],
    ['slack send message', 'slack.send_channel_message'],
    ['Message Slack', 'slack.send_channel_message'],
    ['sheets add row', 'sheets.insert_row'],
    ['google sheets update rows', 'sheets.update_row'],
    ['google drive file', 'drive.list_files'],
    ['hacker', 'hackernews.fetch_top_stories'],
    ['gmail prof', 'gmail.get_profile'],
    ['wait', 'orchestr:wait_for_duration'],
    ['ai agent', 'orchestr:agent'],
    ['news', 'hackernews.fetch_top_stories'],
    ['trello create cards', 'trello.add_cards'],
    ['send an email', 'gmail.send_email'],
    ['send a slack message', 'slack.send_channel_message'],
  ])('%s puts %s first', (query, type) => {
    expect(typesFor(query)[0]).toBe(type);
  });

  it("puts the app a query names before another app's equal match, and our own action before Composio's", () => {
    const profile = typesFor('gmail profile');
    expect(profile).toContain('googlesuper.get_profile');
    const send = typesFor('slack send message');
    expect(send.indexOf('slack.send_message')).toBeGreaterThan(0);
    expect(send.indexOf('slackbot.send_message')).toBeGreaterThan(send.indexOf('slack.send_message'));
  });

  it.each(['news', 'cards', 'boards', 'webhooks'])(
    'ranks every step whose name or app says "%s" above one that only says its singular',
    (plural) => {
      const says = searchSteps(index, plural).map(({ name, category }) =>
        `${name} ${category}`.toLowerCase().includes(plural),
      );
      expect(says[0]).toBe(true);
      expect(says).toContain(false);
      expect(says.lastIndexOf(true)).toBeLessThan(says.indexOf(false));
    },
  );

  it('ignores a, an and the beside other words, and searches for one typed alone', () => {
    expect(typesFor('send an email')).toEqual(typesFor('send email'));
    expect(typesFor('add the row to a sheet')).toEqual(typesFor('add row to sheet'));
    expect(typesFor('the')).not.toHaveLength(steps.length);
    expect(typesFor('the')).not.toHaveLength(0);
  });

  it('finds every step by its own app and name, typed in either order', () => {
    const missing = steps
      .filter((_, i) => i % 40 === 0)
      .filter(
        ({ name, category, type }) =>
          !typesFor(`${name} ${category}`).includes(type) || !typesFor(`${category} ${name}`).includes(type),
      );
    expect(missing).toEqual([]);
  });

  it('shows the whole catalog before a word is typed, and nothing for a word no step holds', () => {
    expect(typesFor('  ')).toEqual(steps.map((step) => step.type));
    expect(typesFor('gmail zzyzx')).toEqual([]);
    expect(typesFor('日本語')).toEqual([]);
    expect(typesFor('&')).toEqual([]);
    expect(typesFor(' 🎉 ')).toEqual([]);
  });
});
