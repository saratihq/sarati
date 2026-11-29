import { triggerNeedsOf } from './trigger-kind';

describe('triggerNeedsOf — what a trigger needs to fire', () => {
  it('a webhook is pushed and listens as no account; chat, schedule, manual and tool triggers are neither', () => {
    expect(triggerNeedsOf('orchestr:webhook')).toEqual({ kind: 'webhook', pushed: true, slot: null });
    for (const type of ['orchestr:chat', 'orchestr:schedule']) {
      expect(triggerNeedsOf(type)).toMatchObject({ pushed: false, slot: null });
    }
    expect(triggerNeedsOf('orchestr:trigger')).toEqual({ kind: null, pushed: false, slot: null });
    expect(triggerNeedsOf('orchestr:tool_trigger')).toEqual({ kind: null, pushed: false, slot: null });
  });

  it("an SDK webhook that signs in is pushed and listens as its app's own credentials", () => {
    expect(triggerNeedsOf('stripe.new_customer')).toEqual({
      kind: 'registered_webhook',
      pushed: true,
      slot: { app: 'stripe', managedOnly: false, ownCredentialsOnly: true },
    });
  });

  it('an SDK poll that signs in to nothing is polled and listens as no account', () => {
    expect(triggerNeedsOf('rss.new_item')).toEqual({ kind: 'polling', pushed: false, slot: null });
  });

  it('a Composio subscription is pushed and listens as a one-click account', () => {
    expect(triggerNeedsOf('github.github_pull_request_event')).toEqual({
      kind: 'composio_subscription',
      pushed: true,
      slot: { app: 'github', managedOnly: true, ownCredentialsOnly: false },
    });
  });

  it('the hand-polled Composio trigger is polled, not pushed, on a one-click account', () => {
    expect(triggerNeedsOf('gmail.gmail_new_email_received')).toEqual({
      kind: 'polling',
      pushed: false,
      slot: { app: 'gmail', managedOnly: true, ownCredentialsOnly: false },
    });
  });
});
