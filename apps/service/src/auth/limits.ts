/** How long a session lasts from its sign-in, however often it refreshes. */
export const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60_000;

/** How long an access token lives; its session's refresh cookie mints the next one. */
export const ACCESS_TTL_SECONDS = 10 * 60;

/** How long a refresh secret just rotated away still mints an access token, for a tab or retry that raced the rotation. */
export const REFRESH_REUSE_GRACE_MS = 30_000;

/** How long an ended or expired session row is kept before the sweep deletes it. */
export const ENDED_SESSION_KEPT_MS = 24 * 60 * 60_000;

/** How long an emailed code works from its send. */
export const CODE_TTL_MS = 10 * 60_000;

/** How long a challenge takes guesses and sends at all, from its first send. */
export const CHALLENGE_TTL_MS = 30 * 60_000;

/** Guesses one challenge takes, across every code it sends. */
export const GUESSES_PER_CHALLENGE = 5;

/** Codes one challenge sends, its first included. */
export const SENDS_PER_CHALLENGE = 3;

/** How long a challenge waits before it sends again. */
export const RESEND_AFTER_MS = 30_000;

/** Sends one address takes in any hour, across all its challenges, each counted from when it was sent. */
export const SENDS_PER_ADDRESS_PER_HOUR = 3;

/** Sends, and guesses, one address takes in any day, across all its challenges, each counted from when it was made. */
export const SENDS_PER_ADDRESS_PER_DAY = 10;
export const GUESSES_PER_ADDRESS_PER_DAY = 10;

/** How long a challenge row is kept: a day past the last send or guess it can take, so its address's budgets count every one. */
export const CHALLENGE_KEPT_MS = CHALLENGE_TTL_MS + 24 * 60 * 60_000;
