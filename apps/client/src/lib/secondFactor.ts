import type { SecondFactor, SecondFactorRequired, SignInProvider } from "@/api/client";

// Persisted in this tab's sessionStorage: a reload finds the sign-in step it was on.
export const SECOND_FACTOR_KEY = "sarati.second-factor";

/** The door a sign-in's first factor came through: a password, a reset's new password, or a provider. */
export type StepDoor = "password" | "reset" | SignInProvider;

/** A sign-in waiting at its second-factor step, as this tab keeps it: never a password. */
export interface KeptStep {
  token: string;
  /** In epoch milliseconds. */
  expiresAt: number;
  door: StepDoor;
  /** Where a provider sign-in goes once it passes. */
  returnTo?: string;
}

const DOORS: readonly string[] = ["password", "reset", "google", "github", "oidc"];

function isKeptStep(value: unknown): value is KeptStep {
  const kept = value as Partial<KeptStep> | null;
  return (
    typeof kept?.token === "string" &&
    kept.token.length > 0 &&
    typeof kept.expiresAt === "number" &&
    Number.isFinite(kept.expiresAt) &&
    typeof kept.door === "string" &&
    DOORS.includes(kept.door) &&
    (kept.returnTo === undefined || typeof kept.returnTo === "string")
  );
}

/** Keep `answer` as this tab's step, timed from now, and return it as kept. */
export function keepSecondFactorStep(answer: SecondFactorRequired, door: StepDoor, returnTo?: string): KeptStep {
  const kept: KeptStep = {
    token: answer.second_factor_token,
    expiresAt: Date.now() + answer.expires_in * 1000,
    door,
    ...(returnTo === undefined ? {} : { returnTo }),
  };
  try {
    window.sessionStorage.setItem(SECOND_FACTOR_KEY, JSON.stringify(kept));
  } catch {
    // Without storage a reload starts the sign-in again.
  }
  return kept;
}

/** The step this tab kept, if it kept one of these `doors`. */
export function keptSecondFactorStep(doors: readonly StepDoor[]): KeptStep | null {
  if (typeof window === "undefined") return null;
  try {
    const kept: unknown = JSON.parse(window.sessionStorage.getItem(SECOND_FACTOR_KEY) ?? "null");
    if (!isKeptStep(kept)) return null;
    return doors.includes(kept.door) ? kept : null;
  } catch {
    return null;
  }
}

/** Forget this tab's step. */
export function forgetSecondFactorStep(): void {
  try {
    window.sessionStorage.removeItem(SECOND_FACTOR_KEY);
  } catch {
    // Nothing was kept without storage.
  }
}

/** A second factor as it is typed: an authenticator code, or a backup code. */
export interface FactorDraft {
  mode: "totp" | "backup";
  value: string;
}

/** How long an authenticator code is, in digits. */
export const TOTP_LENGTH = 6;

const TOTP_CODE = new RegExp(`^\\d{${TOTP_LENGTH}}$`);
const BACKUP_LENGTH = 16;
const BACKUP_CODE = new RegExp(`^[A-Z2-7]{${BACKUP_LENGTH}}$`);

const spelled = (typed: string): string => typed.toUpperCase().replace(/[\s-]/g, "");

/** The backup code `typed` spells, as the service reads it: upper case, without spaces or hyphens; null for anything that cannot be one. */
export function backupCodeOf(typed: string): string | null {
  const code = spelled(typed);
  return BACKUP_CODE.test(code) ? code : null;
}

/** Whether `typed` can't become a backup code — a character none has, or too many — or, once `sent`, isn't a whole one. */
export function backupCodeAmiss(typed: string, sent: boolean): boolean {
  const code = spelled(typed);
  if (code === "") return false;
  return /[^A-Z2-7]/.test(code) || code.length > BACKUP_LENGTH || (sent && code.length < BACKUP_LENGTH);
}

/** Whether `draft` is a whole code, worth one of the account's counted tries. */
export const factorReady = (draft: FactorDraft): boolean =>
  draft.mode === "totp" ? TOTP_CODE.test(draft.value) : backupCodeOf(draft.value) !== null;

/** `draft` as the service takes it. */
export const factorOf = (draft: FactorDraft): SecondFactor =>
  draft.mode === "totp" ? { totp: draft.value } : { backup_code: backupCodeOf(draft.value) ?? draft.value };
