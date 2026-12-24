// Every two-key advisory lock space, so no two collide; the one-key locks are pg-boss's and DBOS's.

/** The trigger activation lock's space: one key per activation. */
export const ACTIVATION_LOCK_SPACE = 7301;

/** The account admission lock's space: one key, so every admission — a password sign-up, a single sign-on account's first sign-in, an identity link, an address taken — takes its turn. */
export const ADMISSION_LOCK_SPACE = 7302;

/** The run admission lock's space: one key per workspace, so its admissions count its runs and record one in turn. */
export const RUN_ADMISSION_LOCK_SPACE = 7303;

/** The invite lock's space: one key per organization, so its invites are made in turn and each counts the ones made before it. */
export const INVITE_LOCK_SPACE = 7304;

/** The invite root lock's space: one key per admission root, so the invites of the accounts sharing its daily emails, in every organization, are made in turn and each counts the emails granted before it. */
export const INVITE_ROOT_LOCK_SPACE = 7305;

/** The address code budget's space: one key per address, so its emailed codes are sent, and guessed, in turn and each counts the ones before it. */
export const ADDRESS_CODE_LOCK_SPACE = 7306;

/** The sign-in record lock's space: one key per account, so its day's sign-in events are counted and written in turn; every wait for it is bounded, so it deadlocks nothing whatever its holder takes next. */
export const ACCOUNT_EVENT_LOCK_SPACE = 7307;

/** The example lock's space: one key per workspace, so two requests for its example make one between them. */
export const EXAMPLE_LOCK_SPACE = 7308;

/** The variable lock's space: one key per workspace, so its variables are added in turn and each counts the ones added before it. */
export const VARIABLE_LOCK_SPACE = 7309;

/** The connected account lock's space: one key per Composio account, shared while a trigger is set up on it and recorded, held alone while one there is deleted, so no delete takes a trigger just set up. */
export const COMPOSIO_ACCOUNT_LOCK_SPACE = 7311;

/** The waiting events lock's space: one key per workspace, so what apps send it while it has no room is stored in turn and each counts what was stored before it. */
export const WAITING_EVENTS_LOCK_SPACE = 7312;
