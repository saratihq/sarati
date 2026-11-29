import { templateBlockers, templateNeeds, type TemplateOffer } from './template-requirements';

const node = (id: string, node_type: string, parameters: Record<string, unknown> = {}, metadata = {}) => ({
  id,
  name: id,
  node_type,
  parameters,
  metadata,
});
const doc = (...nodes: Array<ReturnType<typeof node>>): Record<string, unknown> => ({ nodes, edges: [] });

describe('templateNeeds — what a template needs, worked out from its document', () => {
  it('a schedule into steps signing in to nothing needs no account and no public URL', () => {
    expect(templateNeeds(doc(node('t', 'orchestr:schedule'), node('s', 'text.concat')))).toEqual({
      trigger: { type: 'orchestr:schedule', kind: 'schedule' },
      apps: [],
      ai_providers: [],
      needs_public_url: false,
      needs_one_click: false,
      needs_webhook_secret: false,
      conflicts: [],
    });
  });

  it("an SDK webhook needs its app's own credentials and a public URL", () => {
    const needs = templateNeeds(
      doc(node('t', 'stripe.new_customer', {}, { trigger: true }), node('s', 'text.concat')),
    );
    expect(needs.apps).toEqual([{ app: 'stripe', account: 'own_credentials', node_ids: ['t'] }]);
    expect(needs).toMatchObject({
      needs_public_url: true,
      needs_one_click: false,
      needs_webhook_secret: false,
    });
  });

  it('a step only Composio runs needs a one-click account', () => {
    const needs = templateNeeds(
      doc(node('t', 'orchestr:trigger'), node('s', 'github.create_a_review_for_a_pull_request')),
    );
    expect(needs.apps).toEqual([{ app: 'github', account: 'one_click', node_ids: ['s'] }]);
    expect(needs.needs_one_click).toBe(true);
  });

  it('a Composio subscription needs a one-click account, a public URL and the webhook secret', () => {
    const needs = templateNeeds(doc(node('t', 'github.github_pull_request_event', {}, { trigger: true })));
    expect(needs).toMatchObject({
      trigger: { type: 'github.github_pull_request_event', kind: 'composio_subscription' },
      apps: [{ app: 'github', account: 'one_click', node_ids: ['t'] }],
      needs_public_url: true,
      needs_one_click: true,
      needs_webhook_secret: true,
    });
  });

  it("an AI Agent and an LLM step need their provider's account, either kind", () => {
    const needs = templateNeeds(
      doc(
        node('t', 'orchestr:chat'),
        node('agent', 'orchestr:agent', { model: { provider: 'openai', model: 'x' } }),
        node('llm', 'claude.generate_text'),
        node('post', 'slack.send_channel_message'),
      ),
    );
    expect(needs.apps).toEqual([
      { app: 'openai', account: 'either', node_ids: ['agent'] },
      { app: 'claude', account: 'either', node_ids: ['llm'] },
      { app: 'slack', account: 'either', node_ids: ['post'] },
    ]);
    expect(needs.ai_providers).toEqual(['openai', 'claude']);
  });

  it('one app needing a one-click account and its own credentials is a conflict no slot can serve', () => {
    const needs = templateNeeds(
      doc(
        node('t', 'github.new_pull_request', {}, { trigger: true }),
        node('s', 'github.create_a_review_for_a_pull_request'),
      ),
    );
    expect(needs.conflicts).toEqual(['github']);
    expect(needs.apps).toEqual([{ app: 'github', account: 'one_click', node_ids: ['t', 's'] }]);
  });
});

describe('templateBlockers — what a workspace on this instance lacks for a template', () => {
  const everything: TemplateOffer = {
    triggerOffered: true,
    oneClick: true,
    reach: 'internet',
    verifiesDeliveries: true,
  };
  const webhook = templateNeeds(doc(node('t', 'orchestr:webhook'), node('s', 'text.concat')));
  const appPush = templateNeeds(doc(node('t', 'stripe.new_customer', {}, { trigger: true })));
  const subscription = templateNeeds(
    doc(node('t', 'github.github_pull_request_event', {}, { trigger: true })),
  );

  it('blocks nothing where the instance offers everything', () => {
    for (const needs of [webhook, appPush, subscription])
      expect(templateBlockers(needs, everything)).toEqual([]);
  });

  it('an incoming webhook needs only a URL its senders can reach; an app pushing from the internet needs a public one', () => {
    const network = { ...everything, reach: 'network' as const };
    expect(templateBlockers(webhook, network)).toEqual([]);
    expect(templateBlockers(appPush, network)).toEqual(['needs_public_url']);
    expect(templateBlockers(subscription, network)).toEqual(['needs_public_url']);
    const nowhere = { ...everything, reach: 'this_machine' as const };
    expect(templateBlockers(webhook, nowhere)).toEqual(['needs_public_url']);
  });

  it('names each thing missing, in order', () => {
    expect(
      templateBlockers(subscription, {
        triggerOffered: false,
        oneClick: false,
        reach: 'this_machine',
        verifiesDeliveries: false,
      }),
    ).toEqual(['trigger_not_offered', 'needs_one_click', 'needs_public_url', 'needs_webhook_secret']);
  });
});
