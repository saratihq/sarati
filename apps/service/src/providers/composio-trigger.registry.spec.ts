import { composioTriggerSpec, composioTriggerTypes } from './composio-trigger.registry';

/** The gmail Composio-poll spec, pure: query building mirrors Gmail's search grammar, extraction the live tool shape. */
describe('composio-trigger.registry — gmail.gmail_new_email_received', () => {
  const spec = composioTriggerSpec('gmail.gmail_new_email_received')!;

  it('registers gmail (and only expected types)', () => {
    expect(spec).toBeDefined();
    expect(spec.toolSlug).toBe('GMAIL_FETCH_EMAILS');
    expect(composioTriggerSpec('rss.new-item')).toBeUndefined();
    expect([...composioTriggerTypes()]).toEqual(['gmail.gmail_new_email_received']);
  });

  it('builds the Gmail query grammar from the trigger props + the span, a second wider at both ends', () => {
    const args = spec.buildArguments(
      {
        from: 'boss@corp.com',
        to: 'me@corp.com',
        subject: 'invoice',
        label: { name: 'Work' }, // the dropdown value is an object
        category: 'primary',
      },
      { from: 1_780_000_000, to: 1_780_000_060, size: 20, pageToken: 'second' },
    );
    expect(args).toEqual({
      query:
        'from:(boss@corp.com) to:(me@corp.com) subject:(invoice) label:Work category:primary after:1779999999 before:1780000061',
      max_results: 20,
      page_token: 'second',
    });
  });

  it('accepts a bare-string label and skips empty props', () => {
    const args = spec.buildArguments({ subject: 'x', label: 'Inbox', from: '' }, { from: 1000, size: 20 });
    expect(args).toEqual({ query: 'subject:(x) label:Inbox after:999', max_results: 20 });
  });

  it.each([undefined, '', { name: '' }])('searches the inbox while no label is chosen (%p)', (label) => {
    const args = spec.buildArguments({ label }, { from: 1000, size: 20 });
    expect(args).toEqual({ query: 'in:inbox after:999', max_results: 20 });
  });

  it('reads the token of the next page, which an answer without one leaves out or empty', () => {
    expect(spec.nextPage({ messages: [], nextPageToken: '0123' })).toBe('0123');
    expect(spec.nextPage({ messages: [], nextPageToken: '' })).toBeUndefined();
    expect(spec.nextPage({ messages: [], nextPageToken: null })).toBeUndefined();
    expect(spec.nextPage(null)).toBeUndefined();
  });

  it('extracts each item with its time, keyed by its message id', () => {
    const items = spec.extractItems(
      {
        messages: [
          { messageId: 'b', messageTimestamp: '2026-07-12T15:35:20Z' },
          { messageId: 'c', messageTimestamp: '2026-07-12T14:50:06Z' },
          { messageId: 'a', messageTimestamp: '2026-07-12T15:10:21Z' },
        ],
      },
      {},
    );
    expect(items.map((i) => (i.payload as { messageId: string }).messageId)).toEqual(['b', 'c', 'a']);
    expect(items.map((i) => i.key)).toEqual(['b', 'c', 'a']);
    expect(items[1]!.epochMilliSeconds).toBe(Date.parse('2026-07-12T14:50:06Z'));
  });

  it('falls back to a raw internalDate epoch and skips unparseable messages, keying one with no id by its content', () => {
    const items = spec.extractItems(
      {
        messages: [
          { messageId: 'raw', internalDate: '1780000000000' },
          { internalDate: '1780000000001' },
          { messageId: 'broken', messageTimestamp: 'not-a-date' },
          { messageId: 'empty' },
          'not-an-object',
        ],
      },
      {},
    );
    expect(items.map((i) => [i.epochMilliSeconds, i.key])).toEqual([
      [1_780_000_000_000, 'raw'],
      [1_780_000_000_001, '{"internalDate":"1780000000001"}'],
    ]);
  });

  it('degrades an unexpected envelope to no items (never throws)', () => {
    expect(spec.extractItems(null, {})).toEqual([]);
    expect(spec.extractItems({}, {})).toEqual([]);
    expect(spec.extractItems({ messages: 'nope' }, {})).toEqual([]);
  });
});
