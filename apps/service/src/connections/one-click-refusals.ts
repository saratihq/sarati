const POSTS = /^slack\.(send|schedule|share)_/;

/** What to do about an app's refusal on a one-click account, where the app's own code doesn't say it. */
export function oneClickRefusal(
  actionId: string,
  code: unknown,
): { message: string; details: Record<string, unknown> } | null {
  if (!actionId.startsWith('slack.') || code !== 'not_in_channel') return null;
  const lost = POSTS.test(actionId) ? ', so nothing was posted' : '';
  return {
    message: `You aren't in that Slack channel${lost}. Join it in Slack, then run this again.`,
    details: { code: 'refused_by_app', app_code: code },
  };
}
