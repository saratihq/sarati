const POSTS = /^slack\.(send|schedule|share)_/;
/** Slack's code, by itself or in a sentence of Composio's. */
const NOT_IN_CHANNEL = /\bnot_in_channel\b/;

/** What to do about an app's refusal on a one-click account, where `said`, the app's own code or a sentence with it, doesn't say it. */
export function oneClickRefusal(
  actionId: string,
  said: unknown,
): { message: string; details: Record<string, unknown> } | null {
  if (!actionId.startsWith('slack.') || typeof said !== 'string' || !NOT_IN_CHANNEL.test(said)) return null;
  const lost = POSTS.test(actionId) ? ', so nothing was posted' : '';
  return {
    message: `The Slack account this step uses isn't in that channel${lost}. Join the channel with that account, then run this again.`,
    details: { code: 'refused_by_app', app_code: 'not_in_channel' },
  };
}
