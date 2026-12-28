import type { RefusedKey, TriggerActivationHealth, TriggerTrouble } from "@/api/client";
import { timeAgo } from "@/lib/format";
import { refusedKeyText, REPLACED_SINCE } from "@/lib/refusedKey";
import { nextRunInWords, scheduleInWords } from "@/lib/schedule";
import { toast } from "@/lib/toast";

/** The environments some of a trigger's activations are in, and whether that is every one. */
export interface Scope {
  environments: string[];
  everywhere: boolean;
}

type Trouble = TriggerTrouble["kind"];

export interface HealthView {
  /** When the activations running unheld last asked their app, were sent an event or refused a call; null when nothing records any. A schedule asks nobody. */
  checked: string | null;
  /** When its schedule runs, and next; one for all environments where they agree. */
  schedules: Array<{ environment: string | null; words: string; next: string | null }>;
  /** The environments whose account holds the trigger back or holds it, and each one's reason, which names its fix. */
  heldBack: Array<{ environment: string; reason: string }>;
  /** Your own keys it is in trouble for, each told in place of its reason, and where when there is more than one environment. */
  refusedKeys: Array<{ environments: string[] | null; refused: RefusedKey }>;
  /** Where each trouble is. */
  troubles: Record<Trouble, Scope>;
  /** Where it starts nothing until a check works, until it can be set up at its app again, and until a version that can run is live. */
  untilChecked: Scope;
  untilSetUp: Scope;
  untilPublished: Scope;
  /** Whether an account assigned to an environment would put any of it right; a key's owner replaces the key instead. */
  wantsAccount: boolean;
  /** Where its last check left events for the next ones. */
  moreWaiting: Scope;
  /** The checks whose app listed more at once than a check reads. */
  leftOut: Array<{ environment: string | null; at: string; after: number }>;
  /** What became of events its app sent while there was no room: those that wait, those it was told to send again later, and those thrown away. */
  waitingEvents: Array<{ environment: string | null; count: number; since: string }>;
  turnedAway: Array<{ environment: string | null; since: string; last: string }>;
  thrownAway: Array<{ environment: string | null; at: string; count: number }>;
  /** Each one's last failure, naming its environment when there is more than one. */
  errors: Array<{ environment: string | null; reason: string }>;
}

/** The most serious first. */
const CARD_WORDS: Record<Trouble, string> = {
  not_listening: "Not listening",
  held: "Held",
  failing: "Live, but its trigger is failing",
  refusing: "Live, but its calls are refused",
  waiting: "Live, waiting for other runs to finish",
};

/** Waiting for room is no trouble of the version just released. */
const RELEASE_WORDS: Partial<Record<Trouble, string>> = {
  not_listening: "but its trigger isn't listening",
  held: "but its trigger is held",
  failing: "but its trigger is failing",
  refusing: "but its calls are refused",
};

const TROUBLES = Object.keys(CARD_WORDS) as Trouble[];
const CHECKED_KINDS = new Set<TriggerActivationHealth["kind"]>(["polling", "schedule"]);

function scopeOf(some: TriggerActivationHealth[], all: TriggerActivationHealth[]): Scope {
  return { environments: [...new Set(some.map((h) => h.environment))], everywhere: some.length === all.length };
}

/** `text`, naming the environments it is true of unless that is every one. */
export function scoped(text: string, scope: Scope): string {
  return scope.everywhere ? text : `${text} in ${scope.environments.join(", ")}`;
}

function signOf(h: TriggerActivationHealth): { at: string; what: string } | null {
  if (h.last_refused_at) return { at: h.last_refused_at, what: "Last call refused" };
  if (!h.last_polled_at || h.kind === "schedule") return null;
  return { at: h.last_polled_at, what: h.kind === "polling" ? "Last checked" : "Last event" };
}

/** The latest check, event or refused call. An accepted webhook or chat call isn't recorded here. */
function lastSign(running: TriggerActivationHealth[]): string | null {
  const signs = running.map(signOf).filter((sign) => sign !== null);
  if (signs.length > 0) {
    const latest = signs.reduce((a, b) => (a.at > b.at ? a : b));
    return `${latest.what} ${timeAgo(latest.at)}`;
  }
  return running.some((h) => h.kind === "polling") ? "Not checked yet" : null;
}

function schedulesOf(active: TriggerActivationHealth[]): HealthView["schedules"] {
  const all = active.flatMap(({ environment, schedule }) =>
    schedule
      ? [{ environment, words: scheduleInWords(schedule), next: schedule.next_run_at && nextRunInWords(schedule.next_run_at, schedule) }]
      : [],
  );
  const agree = all.every(({ words, next }) => words === all[0].words && next === all[0].next);
  return agree ? all.slice(0, 1).map((one) => ({ ...one, environment: null })) : all;
}

// A service from before the answer says only whether the trigger listens and whether it is held.
function troubleOf(h: TriggerActivationHealth): Pick<TriggerTrouble, "kind" | "fix"> | null {
  if (h.trouble !== undefined) return h.trouble;
  if (!h.listening) return { kind: "not_listening", fix: null };
  return h.held_back_by_slot ? { kind: "held", fix: null } : null;
}

// One key per notice, however many environments listen with it.
function refusedKeysOf(active: TriggerActivationHealth[], multiEnv: boolean): HealthView["refusedKeys"] {
  const byKey = new Map<string, { environments: string[]; refused: RefusedKey }>();
  for (const { environment, refused_key: refused } of active) {
    if (!refused) continue;
    const key = JSON.stringify({ ...refused, key_revision: undefined });
    const same = byKey.get(key);
    if (same) same.environments.push(environment);
    else byKey.set(key, { environments: [environment], refused });
  }
  return [...byKey.values()].map(({ environments, refused }) => ({ environments: multiEnv ? environments : null, refused }));
}

/** Runtime health across ACTIVE activations; null when there is none. */
export function healthView(health: TriggerActivationHealth[] | null | undefined): HealthView | null {
  const active = (health ?? []).filter((h) => h.active);
  if (active.length === 0) return null;

  const multiEnv = new Set(active.map((h) => h.environment)).size > 1;
  // A held or held-back activation's last_error is why, never a failed run.
  const running = active.filter((h) => !h.held_back_by_slot);
  const failed = running.filter((h) => h.last_error && !h.refused_key);
  const where = (is: (trouble: Pick<TriggerTrouble, "kind" | "fix">, h: TriggerActivationHealth) => boolean): Scope =>
    scopeOf(
      active.filter((h) => {
        const trouble = troubleOf(h);
        return trouble !== null && is(trouble, h);
      }),
      active,
    );
  const each = <T,>(some: TriggerActivationHealth[], of: (h: TriggerActivationHealth) => T | null | undefined) =>
    some.flatMap((h) => {
      const what = of(h);
      return what ? [{ environment: multiEnv ? h.environment : null, ...what }] : [];
    });
  return {
    checked: lastSign(running),
    schedules: schedulesOf(active),
    heldBack: active
      .filter((h) => h.held_back_by_slot && !h.refused_key)
      .map((h) => ({ environment: h.environment, reason: h.last_error ?? "" })),
    refusedKeys: refusedKeysOf(active, multiEnv),
    troubles: {
      not_listening: where(({ kind }) => kind === "not_listening"),
      held: where(({ kind }) => kind === "held"),
      failing: where(({ kind }) => kind === "failing"),
      refusing: where(({ kind }) => kind === "refusing"),
      waiting: where(({ kind }) => kind === "waiting"),
    },
    untilChecked: where(({ kind, fix }, h) => kind === "failing" && fix !== "version" && CHECKED_KINDS.has(h.kind)),
    untilSetUp: where(({ kind, fix }, h) => kind === "failing" && fix !== "version" && !CHECKED_KINDS.has(h.kind)),
    untilPublished: where(({ kind, fix }) => kind === "refusing" || (kind === "failing" && fix === "version")),
    wantsAccount: active.some((h) => {
      const fix = troubleOf(h)?.fix;
      return fix === "account" || (fix === "key" && !h.refused_key);
    }),
    moreWaiting: scopeOf(running.filter((h) => h.more_waiting), active),
    leftOut: each(running, (h) => h.left_out),
    waitingEvents: each(active, (h) => h.waiting_events),
    turnedAway: each(active, (h) => h.turned_away),
    thrownAway: each(active, (h) => h.thrown_away),
    errors: failed.map((h) => ({ environment: multiEnv ? h.environment : null, reason: h.last_error ?? "" })),
  };
}

function worstOf(view: HealthView | null): Trouble | undefined {
  return view ? TROUBLES.find((trouble) => view.troubles[trouble].environments.length > 0) : undefined;
}

/** The most serious trouble of a live trigger in the words the trigger card and the workflow list share; null when it has none. */
export function troubleText(view: HealthView | null): string | null {
  const worst = worstOf(view);
  return view && worst ? scoped(CARD_WORDS[worst], view.troubles[worst]) : null;
}

/** Warns when the trigger of a version just released starts no runs, with the reason, and says whether it did. */
export function warnOfTrigger(done: string, triggers: TriggerActivationHealth[] | null | undefined): boolean {
  const view = healthView(triggers);
  const worst = worstOf(view);
  const words = worst && RELEASE_WORDS[worst];
  if (!view || !words) return false;
  const [mine] = view.refusedKeys;
  const next = mine?.refused.replaced ? REPLACED_SINCE : "Replace it under Integrations.";
  const why = mine ? `${refusedKeyText(mine.refused)} ${next}` : view.heldBack[0]?.reason || view.errors[0]?.reason;
  toast.warning(`${done}, ${words}`, why);
  return true;
}

/** What uses a version just released: `both` once its trigger does too, which an answer without `triggers` is taken to mean. */
export function releaseNote(both: string, triggers: TriggerActivationHealth[] | null | undefined): string {
  if (triggers === null) return "Runs use this version now. Its trigger is still being set up.";
  return triggers?.length === 0 ? "Runs use this version now." : both;
}
