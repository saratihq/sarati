/** How long a session lasts from its sign-in, however often it refreshes. */
export const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60_000;

/** How long an access token lives; its session's refresh cookie mints the next one. */
export const ACCESS_TTL_SECONDS = 10 * 60;

/** How long a refresh secret just rotated away still mints an access token, for a tab or retry that raced the rotation, counted again from each time it is sent its successor's cookie. */
export const REFRESH_REUSE_GRACE_MS = 30_000;

/** How long after a renewal its retries start that grace again: one access token's life, by when a browser that heard nothing holds none to go on with, and a thief's silent retries must end. */
export const REFRESH_RETRIED_FOR_SECONDS = ACCESS_TTL_SECONDS;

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

/** Sends one address takes in any hour from one network, across the challenges begun from it, each counted from when it was sent. */
export const SENDS_PER_NETWORK_PER_HOUR = 3;

/** Sends, and guesses, one address takes in any day from one network, across the challenges begun from it, each counted from when it was made. */
export const SENDS_PER_NETWORK_PER_DAY = 10;
export const GUESSES_PER_NETWORK_PER_DAY = 10;

/** Sends one address takes in any hour, and sends and guesses in any day, from every network together, so a flood from many networks neither mails it without end nor guesses its codes. */
export const SENDS_PER_ADDRESS_PER_HOUR = 10;
export const SENDS_PER_ADDRESS_PER_DAY = 30;
export const GUESSES_PER_ADDRESS_PER_DAY = 30;

/** How long a challenge row is kept: a day past the last send or guess it can take, so its address's budgets count every one. */
export const CHALLENGE_KEPT_MS = CHALLENGE_TTL_MS + 24 * 60 * 60_000;

/** Wrong passwords one mailbox takes, under every spelling of its address, within {@link FAILURE_WINDOW_MS} before its password sign-in pauses; and wrong codes an account takes at sign-in, and wrong passwords or codes one signed-in session gives, before each pauses. */
export const FAILURES_BEFORE_PAUSE = 10;

/** How long a mailbox's wrong passwords are counted together, from the first of them. */
export const FAILURE_WINDOW_MS = 60 * 60_000;

/** How long a mailbox's password sign-in stays paused once it has taken too many wrong passwords. */
export const SIGN_IN_PAUSE_MS = 60 * 60_000;

/** How often an account is emailed that one of its signed-in sessions gave too many wrong passwords or codes, at most. */
export const CONFIRM_NOTICE_EVERY_MS = 24 * 60 * 60_000;

/** How long a mailbox's failure count is kept after its last wrong password. */
export const FAILURES_KEPT_MS = 24 * 60 * 60_000;

/** How long a password stays checked against the breached list before a sign-in checks it again. */
export const BREACH_RECHECK_AFTER_MS = 7 * 24 * 60 * 60_000;

/** How long a sign-in's second-factor step waits for its code, from the first factor. */
export const SECOND_FACTOR_TTL_MS = 5 * 60_000;

/** Codes one second-factor step judges. */
export const SECOND_FACTOR_ATTEMPTS = 5;

/** An authenticator code's step, its length and how many steps either side of now it may be from (persisted: every enrolled authenticator app holds them). */
export const TOTP_PERIOD_S = 30;
export const TOTP_DIGITS = 6;
export const TOTP_WINDOW_STEPS = 1;

/** The random bytes of an authenticator secret (persisted: RFC 4648 base32 in every enrolled authenticator app). */
export const TOTP_SECRET_BYTES = 20;

/** How long a two-step set-up waits for its first code before it is swept. */
export const TWO_STEP_SETUP_TTL_MS = 30 * 60_000;

/** Backup codes one set holds, and the random bytes of each (persisted: their format and hash). */
export const BACKUP_CODE_COUNT = 10;
export const BACKUP_CODE_BYTES = 10;

/** How long a record of a sign-in, an ended session or a pause is kept. */
export const SIGN_IN_EVENT_KEPT_DAYS = 90;

/** The sign-ins, the ended sessions, and the pauses of a signed-in device for each factor, of one account that each get a row of their own in a UTC day; the rest of that day share one. */
export const SIGN_IN_EVENT_ROWS_PER_DAY = 20;

/** The most recording one of them may take, and may wait for any one lock, before the record is given up: the longest a queue of sign-ins on one account holds its connections for it. */
export const SIGN_IN_EVENT_WAIT_MS = 1_000;
export const SIGN_IN_EVENT_LOCK_WAIT_MS = 250;
