/** How long a session lasts from its sign-in, however often it refreshes. */
export const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60_000;

/** How long an access token lives; its session's refresh cookie mints the next one. */
export const ACCESS_TTL_SECONDS = 10 * 60;

/** How long a refresh secret just rotated away still mints an access token, for a tab or retry that raced the rotation. */
export const REFRESH_REUSE_GRACE_MS = 30_000;

/** How long an ended or expired session row is kept before the sweep deletes it. */
export const ENDED_SESSION_KEPT_MS = 24 * 60 * 60_000;
