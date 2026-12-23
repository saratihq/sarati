/** Apps that spell their name otherwise than capitals at the front of each word: the client's own list (`lib/connections.ts`), held to it by this file's spec. */
export const SPELLED_OTHERWISE: ReadonlyMap<string, string> = new Map([
  ['ai', 'AI'],
  ['clickup', 'ClickUp'],
  ['csv', 'CSV'],
  ['github', 'GitHub'],
  ['graphql', 'GraphQL'],
  ['hackernews', 'Hacker News'],
  ['http', 'HTTP'],
  ['hubspot', 'HubSpot'],
  ['json', 'JSON'],
  ['openai', 'OpenAI'],
  ['pdf', 'PDF'],
  ['qrcode', 'QR Code'],
  ['rss', 'RSS'],
  ['xml', 'XML'],
]);

/** An app's name as a message writes it: `google-sheets` as `Google Sheets`. */
export function appName(slug: string): string {
  const spelled = SPELLED_OTHERWISE.get(slug);
  if (spelled) return spelled;
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}
