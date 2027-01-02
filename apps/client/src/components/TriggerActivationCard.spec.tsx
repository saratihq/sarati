import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RefusedKey, TriggerActivationHealth, TriggerTrouble } from "@/api/client";
import TriggerActivationCard from "@/components/TriggerActivationCard";
import { useToasts } from "@/lib/toast";
import { warnOfTrigger } from "@/lib/triggerHealth";

let query = "";
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(query) }));
beforeEach(() => {
  query = "";
});

const nodes = [{ id: "watch", node_type: "slack.new_channel", metadata: { trigger: true } }];

const REFUSAL =
  "production has no Slack account yet, so this trigger starts no runs. An owner or admin of the workspace picks one of their own under Integrations → Environments.";

const HELD_POLL =
  "The Slack account for production no longer works, so this trigger starts no runs. An owner or admin of the workspace connects Slack again and picks that account under Integrations → Environments.";

const HELD_WEBHOOK =
  "The Stripe account for production no longer works. New events still start runs, but Sarati can't change this trigger until that is fixed. An owner or admin of the workspace connects Stripe again and picks that account under Integrations → Environments.";

const activation = (over: Partial<TriggerActivationHealth>): TriggerActivationHealth => ({
  environment: "production",
  environment_id: "env-production",
  trigger_type: "slack.new_channel",
  kind: "polling",
  active: true,
  held_back_by_slot: false,
  listening: true,
  status: "ok",
  last_polled_at: null,
  last_error: null,
  last_refused_at: null,
  more_waiting: false,
  left_out: null,
  updated_at: null,
  trouble: null,
  ...over,
});

const trouble = (kind: TriggerTrouble["kind"], fix: TriggerTrouble["fix"] = null): TriggerTrouble => ({
  kind,
  fix,
  since: null,
  since_at_least: false,
  lasting: false,
});

const card = (health: TriggerActivationHealth[]) =>
  render(<TriggerActivationCard workflowId="wf-1" nodes={nodes} liveVersion={1} hasUnpublished={false} health={health} />);

describe("TriggerActivationCard", () => {
  it("leads to the editor, where a trigger that isn't listening is put right", () => {
    card([activation({ listening: false, last_error: "HTTP 404", trouble: trouble("not_listening") })]);
    expect(screen.getByRole("link", { name: "Change it in the editor" })).toHaveAttribute("href", "/workflows/wf-1/edit");
  });

  it("says of one that isn't live what to do, and to someone who may not publish who does it", () => {
    const shown = (canPublish: boolean) => <TriggerActivationCard workflowId="wf-1" nodes={nodes} liveVersion={null} hasUnpublished health={[]} canPublish={canPublish} />;
    const { rerender } = render(shown(true));
    expect(screen.getByText("Not live yet — publish a version to start it")).toBeInTheDocument();
    rerender(shown(false));
    expect(screen.getByText("Not live yet. An owner or admin publishes it.")).toBeInTheDocument();
  });

  it("says since when it is off and by whom, a key or assistant of theirs named, and nothing its trigger last said", () => {
    const off = { off_since: "2026-12-25T15:52:00.000Z", off_by: "Nina Vale", off_made_by: { kind: "agent", name: "Helper", client_id: "c" } } as const;
    const health = [activation({ listening: false, last_error: "HTTP 404", trouble: trouble("not_listening") })];
    render(<TriggerActivationCard workflowId="wf-1" nodes={nodes} liveVersion={1} hasUnpublished switched={off} health={health} />);
    expect(screen.getByText(/^Off since/)).toHaveTextContent("Off since Dec 25, 3:52 PM, by Nina Vale via Assistant Helper");
    expect(screen.queryByText(/^Live|Not listening|HTTP 404/)).toBeNull();
  });

  it("says when the newest version isn't what is live", () => {
    render(<TriggerActivationCard workflowId="wf-1" nodes={nodes} liveVersion={1} hasUnpublished health={[activation({})]} />);
    expect(screen.getByText("Live — the newest version isn't published yet")).toBeInTheDocument();
  });

  it("shows a trigger its environment's account holds back as not listening, giving the reason and its fix, never as a failed run", () => {
    card([activation({ held_back_by_slot: true, listening: false, status: "error", last_error: REFUSAL, trouble: trouble("not_listening", "account") })]);

    expect(screen.getByText("Not listening")).toBeTruthy();
    expect(screen.getByText(REFUSAL)).toBeTruthy();
    expect(screen.queryByText(/^Live/)).toBeNull();
    expect(screen.queryByText(/Trigger error/)).toBeNull();
    expect(screen.queryByText("Not checked yet")).toBeNull();
  });

  it("asks its owner for a new key where theirs was refused, once for every environment, and sends anyone else to the accounts", () => {
    const reason = "GitHub refused the key of the account for production. The owner of the GitHub key replaces it under Integrations.";
    const refused_key: RefusedKey = { connection_id: "c1", app: "GitHub", account: "ana@example.com", trouble: "refused", replaced: false, note: "This trigger starts no runs." };
    const held = { held_back_by_slot: true, listening: false, status: "error" as const, last_error: reason, trouble: trouble("not_listening", "key") };
    const mine = card([activation({ ...held, refused_key }), activation({ ...held, environment: "staging", environment_id: "e2", refused_key })]);
    expect(screen.getByTestId("refused-key")).toHaveTextContent(
      "production, staging: GitHub refused the key of ana@example.com. Replace keyThis trigger starts no runs.",
    );
    expect(screen.queryByText(reason)).toBeNull();
    expect(screen.queryByRole("link", { name: "Open Environments" })).toBeNull();
    mine.unmount();

    const told = (replaced: boolean) => {
      useToasts.setState({ toasts: [] });
      warnOfTrigger("Published", [activation({ ...held, refused_key: { ...refused_key, account: replaced ? null : "ana@example.com", replaced } })]);
      return useToasts.getState().toasts.map(({ description }) => description);
    };
    expect(told(false)).toEqual(["GitHub refused the key of ana@example.com. Replace it under Integrations."]);
    expect(told(true)).toEqual(["GitHub refused the key used here. It has been replaced since."]);

    card([activation({ ...held, refused_key: null })]);
    expect(screen.getByText(reason)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Replace key" })).toBeNull();
    expect(screen.getByRole("link", { name: "Open Environments" })).toHaveAttribute("href", "/integrations?picker=0#environments");
  });

  it("names the environment it is held back in while it listens in another", () => {
    const staging = REFUSAL.replace("production", "staging");
    card([
      activation({ last_polled_at: new Date().toISOString() }),
      activation({
        environment: "staging",
        environment_id: "env-staging",
        held_back_by_slot: true,
        listening: false,
        status: "error",
        last_error: staging,
        trouble: trouble("not_listening", "account"),
      }),
    ]);

    expect(screen.getByText("Not listening in staging")).toBeTruthy();
    expect(screen.getByText(staging)).toBeTruthy();
    expect(screen.getByText(/^Last checked/)).toBeTruthy();
    expect(screen.queryByText(/Trigger error/)).toBeNull();
  });

  it("shows a held poll as not listening, saying it picks up from where it stopped", () => {
    card([activation({ held_back_by_slot: true, listening: false, status: "error", last_error: HELD_POLL, trouble: trouble("not_listening", "account") })]);

    expect(screen.getByText("Not listening")).toBeTruthy();
    expect(screen.getByText(HELD_POLL)).toBeTruthy();
    expect(screen.queryByText(/^Held/)).toBeNull();
    expect(screen.queryByText(/Trigger error/)).toBeNull();
  });

  it("shows a held webhook, whose app's deliveries still run, as held and never as not listening", () => {
    render(
      <TriggerActivationCard
        workflowId="wf-1"
        nodes={[{ id: "watch", node_type: "stripe.new_customer", metadata: { trigger: true } }]}
        liveVersion={1}
        hasUnpublished={false}
        health={[
          activation({
            trigger_type: "stripe.new_customer",
            kind: "registered_webhook",
            held_back_by_slot: true,
            listening: true,
            status: "error",
            last_error: HELD_WEBHOOK,
            trouble: trouble("held", "account"),
          }),
        ]}
      />,
    );

    expect(screen.getByText("Held")).toBeTruthy();
    expect(screen.getByText(HELD_WEBHOOK)).toBeTruthy();
    expect(screen.queryByText(/Not listening/)).toBeNull();
    expect(screen.queryByText(/^Live/)).toBeNull();
    expect(screen.queryByText(/Trigger error/)).toBeNull();
  });

  it("names the environment a trigger is held in while it listens unheld in another", () => {
    card([
      activation({ last_polled_at: new Date().toISOString() }),
      activation({
        environment: "staging",
        environment_id: "env-staging",
        kind: "composio_subscription",
        held_back_by_slot: true,
        listening: true,
        status: "error",
        last_error: HELD_WEBHOOK,
        trouble: trouble("held", "account"),
      }),
    ]);

    expect(screen.getByText("Held in staging")).toBeTruthy();
    expect(screen.getByText(/^Last checked/)).toBeTruthy();
  });

  it("shows a trigger whose stand-up failed as not listening, with the app's error, never as live", () => {
    card([activation({ status: "error", listening: false, last_error: "slack refused the stand-up", trouble: trouble("not_listening", "trigger") })]);

    expect(screen.getByText("Not listening")).toBeTruthy();
    expect(screen.queryByText("Live")).toBeNull();
    expect(screen.getByText("Trigger error: slack refused the stand-up")).toBeTruthy();
  });

  describe("when its checks fail", () => {
    const failed = {
      status: "error",
      last_polled_at: new Date().toISOString(),
      last_error: "Slack answered 500",
      trouble: trouble("failing", "trigger"),
    } as const;
    const dot = (text: string) => (screen.getByText(text).previousElementSibling as HTMLElement).style.background;

    it.each(["polling", "schedule"] as const)("says a trigger of kind %s is failing, with the whole error and that nothing starts", (kind) => {
      const long = `Slack answered 500: ${"the reason goes on ".repeat(20)}and ends here`;
      card([activation({ ...failed, kind, last_error: long })]);

      expect(dot("Live, but its trigger is failing")).toBe("var(--orchestr-warning)");
      expect(screen.queryByText("Live")).toBeNull();
      expect(screen.getByText(`Trigger error: ${long}`)).toBeTruthy();
      expect(screen.getByText("No runs start until a check works.")).toBeTruthy();
    });

    it("reads live again after a check that works", () => {
      card([activation({ ...failed, status: "ok", last_error: null, trouble: null })]);

      expect(dot("Live")).toBe("var(--orchestr-success)");
      expect(screen.queryByText(/failing|No runs start|Trigger error/)).toBeNull();
    });

    it("names the environments it fails in, each with its own error, while it works in another", () => {
      card([
        activation({ last_polled_at: new Date().toISOString() }),
        activation({ ...failed, environment: "staging", environment_id: "env-staging" }),
        activation({ ...failed, environment: "qa", environment_id: "env-qa", last_error: "Slack answered 401" }),
      ]);

      expect(screen.getByText("Live, but its trigger is failing in staging, qa")).toBeTruthy();
      expect(screen.getByText("No runs start in staging, qa until a check works.")).toBeTruthy();
      expect(screen.getByText("Trigger error: staging: Slack answered 500")).toBeTruthy();
      expect(screen.getByText("Trigger error: qa: Slack answered 401")).toBeTruthy();
    });

    it("says it waits, not that nothing starts, while its workspace runs as many as it may", () => {
      card([activation({ ...failed, status: "at_run_limit", last_error: "This workspace already has 3 runs running", trouble: trouble("waiting") })]);

      expect(dot("Live, waiting for other runs to finish")).toBe("var(--orchestr-warning)");
      expect(screen.getByText("Trigger error: This workspace already has 3 runs running")).toBeTruthy();
      expect(screen.getByText("What is waiting starts by itself once there is room.")).toBeTruthy();
      expect(screen.queryByText(/failing|No runs start/)).toBeNull();
    });

    it("says one its app no longer lets renew starts nothing until it can be set up there again, beside a poll that starts nothing until a check works", () => {
      card([
        activation({ ...failed, kind: "composio_subscription", last_error: "The account has expired" }),
        activation({ ...failed, environment: "staging", environment_id: "env-staging" }),
      ]);

      expect(dot("Live, but its trigger is failing")).toBe("var(--orchestr-warning)");
      expect(screen.getByText("No runs start in production until it can be set up at its app again.")).toBeTruthy();
      expect(screen.getByText("No runs start in staging until a check works.")).toBeTruthy();
    });

    it("leaves an app's event that couldn't start a run live, since the next one may", () => {
      card([activation({ ...failed, kind: "composio_subscription", last_error: "This event can't run", trouble: null })]);

      expect(dot("Live")).toBe("var(--orchestr-success)");
      expect(screen.getByText("Trigger error: This event can't run")).toBeTruthy();
      expect(screen.queryByText(/No runs start/)).toBeNull();
    });

    it.each(["polling", "composio_subscription"] as const)(
      "says one of kind %s is failing until a version that can run is live, where the live one can't",
      (kind) => {
        card([activation({ ...failed, kind, last_error: "Workflow can't run", trouble: trouble("failing", "version") })]);

        expect(dot("Live, but its trigger is failing")).toBe("var(--orchestr-warning)");
        expect(screen.getByText("No runs start until a version that can run is live.")).toBeTruthy();
        expect(screen.queryByText(/until a check works/)).toBeNull();
      },
    );

    it("says not listening, never failing, for one that couldn't be set up", () => {
      card([activation({ ...failed, listening: false, trouble: trouble("not_listening", "trigger") })]);

      expect(screen.getByText("Not listening")).toBeTruthy();
      expect(screen.queryByText(/failing|No runs start/)).toBeNull();
    });
  });

  describe("when it last heard anything", () => {
    const tenMinutesAgo = new Date(Date.now() - 10 * 60_000).toISOString();
    const lines = () => screen.queryAllByText(/polled|checked|event/i).map((line) => line.textContent);

    it("says an app trigger isn't checked yet, then when it was last checked", () => {
      const { unmount } = card([activation({ kind: "polling" })]);
      expect(lines()).toEqual(["Not checked yet"]);
      unmount();
      card([activation({ kind: "polling", last_polled_at: tenMinutesAgo })]);
      expect(lines()).toEqual(["Last checked 10m ago"]);
    });

    it.each([null, tenMinutesAgo])("says nothing of checks for a schedule, last looked at %s", (last_polled_at) => {
      card([activation({ kind: "schedule", last_polled_at })]);
      expect(screen.getByText("Live")).toBeInTheDocument();
      expect(lines()).toEqual([]);
    });

    it.each(["webhook", "chat", "registered_webhook", "composio_subscription"] as const)(
      "says nothing of polling for a trigger of kind %s, which is called and never polled",
      (kind) => {
        card([activation({ kind })]);
        expect(screen.getByText("Live")).toBeInTheDocument();
        expect(lines()).toEqual([]);
      },
    );

    it("calls an app's delivery an event and a poll a check, and shows the latest of them", () => {
      const now = new Date().toISOString();
      const event = card([activation({ kind: "composio_subscription", last_polled_at: tenMinutesAgo }), activation({ kind: "webhook" })]);
      expect(lines()).toEqual(["Last event 10m ago"]);
      event.unmount();
      card([activation({ kind: "polling", last_polled_at: now }), activation({ kind: "composio_subscription", last_polled_at: tenMinutesAgo })]);
      expect(lines()).toEqual(["Last checked just now"]);
    });
  });

  describe("when a schedule runs", () => {
    const daily = { cron: "0 9 * * *", interval_minutes: null, timezone: "Asia/Dubai", next_run_at: "2099-12-28T05:00:00.000Z" };
    const schedule = (over: Partial<TriggerActivationHealth> = {}) =>
      activation({ kind: "schedule", trigger_type: "orchestr:schedule", schedule: daily, ...over });

    it("says when it repeats and when it runs next", () => {
      card([schedule()]);

      expect(screen.getByText("Every day at 9:00 AM, Asia/Dubai")).toBeInTheDocument();
      expect(screen.getByText("Next run Dec 28, 5:00 AM, your time")).toBeInTheDocument();
    });

    it("names no next run while its trouble keeps it from starting one", () => {
      card([schedule({ schedule: { ...daily, next_run_at: null }, status: "error", last_error: "why", trouble: trouble("failing", "trigger") })]);

      expect(screen.getByText("Every day at 9:00 AM, Asia/Dubai")).toBeInTheDocument();
      expect(screen.queryByText(/Next run/)).toBeNull();
    });

    it("says it once for environments that agree, and names each where they don't", () => {
      const { unmount } = card([schedule(), schedule({ environment: "staging" })]);
      expect(screen.getAllByText(/Every day/).map((line) => line.firstChild!.textContent)).toEqual(["Every day at 9:00 AM, Asia/Dubai"]);
      unmount();

      card([schedule(), schedule({ environment: "staging", schedule: { ...daily, cron: "0 9 * * 1" } })]);
      expect(screen.getAllByText(/ at 9:00 AM/).map((line) => line.firstChild!.textContent)).toEqual([
        "production: Every day at 9:00 AM, Asia/Dubai",
        "staging: Every Monday at 9:00 AM, Asia/Dubai",
      ]);
    });
  });

  describe("a schedule that is off", () => {
    const off = { off_since: "2026-12-25T15:52:00.000Z", off_by: "Nina Vale", off_made_by: null };
    const timer = (parameters?: Record<string, unknown>) => [{ id: "at", node_type: "orchestr:schedule", metadata: { trigger: true }, parameters }];
    const offCard = (over: Partial<React.ComponentProps<typeof TriggerActivationCard>> = {}) =>
      render(
        <TriggerActivationCard
          workflowId="wf-1"
          nodes={timer({ cron: "0 9 * * 1-5", timezone: "Asia/Dubai" })}
          liveVersion={1}
          hasUnpublished={false}
          switched={off}
          health={[]}
          {...over}
        />,
      );

    it("keeps saying when it repeats, without a next run", () => {
      offCard();
      expect(screen.getByText(/^Off since/)).toBeInTheDocument();
      expect(screen.getByText("Every Monday to Friday at 9:00 AM, Asia/Dubai")).toBeInTheDocument();
      expect(screen.queryByText(/Next run/)).toBeNull();
    });

    it.each([
      ["the newest version, which it reads, isn't the live one", { hasUnpublished: true }],
      ["none is live", { liveVersion: null }],
      ["it is on, and its health tells it", { switched: null }],
      ["it isn't started by a schedule", { nodes: [{ ...timer({ cron: "0 9 * * *" })[0], node_type: "orchestr:webhook" }] }],
    ])("doesn't where %s", (_, over) => {
      offCard(over);
      expect(screen.queryByText(/ at 9:00 AM/)).toBeNull();
    });
  });

  describe("a webhook whose live version can't run", () => {
    const REASON = "Workflow can't run: Duplicate node id: send";
    const refused = (over: Partial<TriggerActivationHealth> = {}) =>
      activation({
        kind: "webhook",
        trigger_type: "orchestr:webhook",
        status: "error",
        last_error: REASON,
        last_refused_at: new Date(Date.now() - 5 * 60_000).toISOString(),
        trouble: trouble("refusing", "version"),
        ...over,
      });

    it("says that calls are refused, when the last one was and why", () => {
      card([refused()]);

      expect(screen.getByText("Live, but its calls are refused")).toBeTruthy();
      expect(screen.getByText("Last call refused 5m ago")).toBeTruthy();
      expect(screen.getByText(`Trigger error: ${REASON}`)).toBeTruthy();
      expect(screen.getByText("No runs start until a version that can run is live.")).toBeTruthy();
    });

    it("names the environment calls are refused in while another takes them", () => {
      card([refused(), activation({ kind: "webhook", environment: "staging", environment_id: "env-staging" })]);

      expect(screen.getByText("Live, but its calls are refused in production")).toBeTruthy();
      expect(screen.getByText("No runs start in production until a version that can run is live.")).toBeTruthy();
    });

    it("reads live once a call is accepted", () => {
      card([refused({ status: "idle", last_error: null, last_refused_at: null, trouble: null })]);

      expect(screen.getByText("Live")).toBeTruthy();
      expect(screen.queryByText(/refused/)).toBeNull();
    });
  });

  it("links to the environments only where an account there puts it right", () => {
    const link = () => screen.queryByRole("link", { name: "Open Environments" });
    const lost = card([activation({ held_back_by_slot: true, listening: false, status: "error", last_error: REFUSAL, trouble: trouble("not_listening", "account") })]);
    expect(link()?.getAttribute("href")).toBe("/integrations?picker=0#environments");
    lost.unmount();
    card([activation({ status: "error", last_error: "Slack answered 500", trouble: trouble("failing", "trigger") })]);
    expect(link()).toBeNull();
  });

  it("takes focus when opened from an email's link, and only then", () => {
    const opened = (search: string) => {
      query = search;
      const { container, unmount } = card([activation({})]);
      const focused = document.activeElement === container.querySelector("section");
      unmount();
      return focused;
    };
    expect(["focus=trigger", "", "focus=failure-emails"].map(opened)).toEqual([true, false, false]);
  });

  it("takes that focus once its trigger is there, when the workflow comes later than the page", () => {
    query = "focus=trigger";
    const at = (steps: typeof nodes) => <TriggerActivationCard workflowId="wf-1" nodes={steps} liveVersion={1} hasUnpublished={false} health={[]} />;
    const { container, rerender } = render(at([]));
    rerender(at(nodes));
    expect(document.activeElement).toBe(container.querySelector("section"));
  });

  it("says whether it listens and is held, and shows the error, where a service from before says nothing of its trouble", () => {
    const old = (over: Partial<TriggerActivationHealth>) => card([activation({ status: "error", trouble: undefined, ...over })]);
    const deaf = old({ listening: false, last_error: "HTTP 404" });
    expect(screen.getByText("Not listening")).toBeTruthy();
    deaf.unmount();
    const held = old({ held_back_by_slot: true, last_error: HELD_WEBHOOK });
    expect(screen.getByText("Held")).toBeTruthy();
    held.unmount();
    old({ last_error: "HTTP 500" });
    expect(screen.getByText("Trigger error: HTTP 500")).toBeTruthy();
  });

  it("says that more are waiting, and stays live", () => {
    card([activation({ last_polled_at: new Date().toISOString(), more_waiting: true })]);

    expect(screen.getByText("Live")).toBeTruthy();
    expect(screen.getByText("More are waiting. They start at the next checks.")).toBeTruthy();
  });

  it("says when a check left items out, after how many and where", () => {
    const at = new Date(2026, 11, 23, 9, 12).toISOString();
    card([
      activation({ left_out: { at, after: 25_000 } }),
      activation({ environment: "staging", environment_id: "env-staging" }),
    ]);

    expect(screen.getByText("Live")).toBeTruthy();
    expect(
      screen.getByText(
        /^On Dec 23, 9:12\sAM in production, the app listed more than 25,000 items at once\. The ones after that were left out\.$/,
      ),
    ).toBeTruthy();
  });

  describe("with events its app sent while the workspace had no room", () => {
    const at = (minute: number) => new Date(2026, 11, 24, 9, minute).toISOString();
    const push = { kind: "composio_subscription", status: "idle" } as const;

    it("says how many wait and since when, and that they start by themselves", () => {
      card([activation({ ...push, waiting_events: { count: 3, since: at(5) }, trouble: trouble("waiting") })]);

      expect(screen.getByText("Live, waiting for other runs to finish")).toBeTruthy();
      expect(screen.getByText("What is waiting starts by itself once there is room.")).toBeTruthy();
      expect(screen.getByText(/^3 events are waiting, the oldest since Dec 24, 9:05\sAM\.$/)).toBeTruthy();
    });

    it("still says so while another trouble comes first, naming the environment", () => {
      card([
        activation({ ...push, listening: false, status: "error", waiting_events: { count: 1, since: at(5) }, trouble: trouble("not_listening") }),
        activation({ ...push, environment: "staging", environment_id: "env-staging" }),
      ]);

      expect(screen.getByText("Not listening in production")).toBeTruthy();
      expect(screen.getByText(/^1 event is waiting in production, the oldest since Dec 24, 9:05\sAM\.$/)).toBeTruthy();
    });

    it.each([
      ["once", 5, /^On Dec 24, 9:05\sAM, events could neither start nor wait, so the app was told to send them again later\. Some may be missing\.$/],
      ["for a while", 40, /^Between Dec 24, 9:05\sAM and Dec 24, 9:40\sAM, events could neither start nor wait, /],
    ])("says when its app was told to send them again later, %s, and stays live", (_name, last, words) => {
      card([activation({ ...push, turned_away: { since: at(5), last: at(last) } })]);

      expect(screen.getByText("Live")).toBeTruthy();
      expect(screen.getByText(words)).toBeTruthy();
    });

    it.each([
      [1, "1 waiting event was"],
      [1200, "1,200 waiting events were"],
    ])("says that a change threw %i away, and when", (count, events) => {
      card([activation({ ...push, thrown_away: { at: at(5), count } })]);

      expect(screen.getByText("Live")).toBeTruthy();
      expect(
        screen.getByText(new RegExp(`^On Dec 24, 9:05\\sAM, the trigger or its account changed, so ${events} thrown away\\.$`)),
      ).toBeTruthy();
    });
  });
});
