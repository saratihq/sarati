import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { TriggerActivationHealth } from "@/api/client";
import TriggerActivationCard from "@/components/TriggerActivationCard";

const nodes = [{ id: "watch", node_type: "slack.new_channel", metadata: { trigger: true } }];

const REFUSAL =
  "production has no slack account assigned, so \"When a channel is created\" can't run there — an owner assigns one under Integrations → Environments";

const HELD_POLL =
  "production's slack account isn't active, so \"When a channel is created\" is held: it isn't polled, and picks up from where it stopped once the account is active again — the account's owner tests it under Integrations once it works again, or an owner reassigns the slot under Integrations → Environments";

const HELD_WEBHOOK =
  "production's stripe account isn't active, so \"When a customer signs up\" is held: what stripe sends still starts runs, and nothing is changed at stripe until the account is active again — the account's owner tests it under Integrations once it works again, or an owner reassigns the slot under Integrations → Environments";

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
  ...over,
});

const card = (health: TriggerActivationHealth[]) =>
  render(<TriggerActivationCard nodes={nodes} liveVersion={1} hasUnpublished={false} health={health} />);

describe("TriggerActivationCard", () => {
  it("shows a trigger its environment's account holds back as not listening, giving the reason and its fix, never as a failed run", () => {
    card([activation({ held_back_by_slot: true, listening: false, status: "error", last_error: REFUSAL })]);

    expect(screen.getByText("Not listening")).toBeTruthy();
    expect(screen.getByText(REFUSAL)).toBeTruthy();
    expect(screen.queryByText(/^Live/)).toBeNull();
    expect(screen.queryByText(/Trigger error/)).toBeNull();
    expect(screen.queryByText("Not polled yet")).toBeNull();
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
      }),
    ]);

    expect(screen.getByText("Not listening in staging")).toBeTruthy();
    expect(screen.getByText(staging)).toBeTruthy();
    expect(screen.getByText(/^Last checked/)).toBeTruthy();
    expect(screen.queryByText(/Trigger error/)).toBeNull();
  });

  it("shows a held poll as not listening, saying it picks up from where it stopped", () => {
    card([activation({ held_back_by_slot: true, listening: false, status: "error", last_error: HELD_POLL })]);

    expect(screen.getByText("Not listening")).toBeTruthy();
    expect(screen.getByText(HELD_POLL)).toBeTruthy();
    expect(screen.queryByText(/^Held/)).toBeNull();
    expect(screen.queryByText(/Trigger error/)).toBeNull();
  });

  it("shows a held webhook, whose app's deliveries still run, as held and never as not listening", () => {
    render(
      <TriggerActivationCard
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
      }),
    ]);

    expect(screen.getByText("Held in staging")).toBeTruthy();
    expect(screen.getByText(/^Last checked/)).toBeTruthy();
  });

  it("shows a trigger whose stand-up failed as not listening, with the app's error, never as live", () => {
    card([activation({ status: "error", listening: false, last_error: "slack refused the stand-up" })]);

    expect(screen.getByText("Not listening")).toBeTruthy();
    expect(screen.queryByText("Live")).toBeNull();
    expect(screen.getByText("Trigger error: slack refused the stand-up")).toBeTruthy();
  });

  describe("when its checks fail", () => {
    const failed = { status: "error", last_polled_at: new Date().toISOString(), last_error: "Slack answered 500" } as const;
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
      card([activation({ ...failed, status: "ok", last_error: null })]);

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
      card([activation({ ...failed, status: "at_run_limit", last_error: "This workspace already has 3 runs running" })]);

      expect(dot("Live, waiting for other runs to finish")).toBe("var(--orchestr-warning)");
      expect(screen.getByText("Trigger error: This workspace already has 3 runs running")).toBeTruthy();
      expect(screen.getByText("What is waiting starts by itself once there is room.")).toBeTruthy();
      expect(screen.queryByText(/failing|No runs start/)).toBeNull();
    });

    it("leaves an app's event that couldn't start a run live, since the next one may", () => {
      card([activation({ ...failed, kind: "composio_subscription", last_error: "This version can't run" })]);

      expect(dot("Live")).toBe("var(--orchestr-success)");
      expect(screen.getByText("Trigger error: This version can't run")).toBeTruthy();
      expect(screen.queryByText(/No runs start/)).toBeNull();
    });

    it("says not listening, never failing, for one that couldn't be set up", () => {
      card([activation({ ...failed, listening: false })]);

      expect(screen.getByText("Not listening")).toBeTruthy();
      expect(screen.queryByText(/failing|No runs start/)).toBeNull();
    });
  });

  describe("when it last heard anything", () => {
    const tenMinutesAgo = new Date(Date.now() - 10 * 60_000).toISOString();
    const lines = () => screen.queryAllByText(/polled|checked|event/i).map((line) => line.textContent);

    it.each(["polling", "schedule"] as const)("says a trigger of kind %s isn't polled yet, then when it was last checked", (kind) => {
      const { unmount } = card([activation({ kind })]);
      expect(lines()).toEqual(["Not polled yet"]);
      unmount();
      card([activation({ kind, last_polled_at: tenMinutesAgo })]);
      expect(lines()).toEqual(["Last checked 10m ago"]);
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

  describe("a webhook whose live version can't run", () => {
    const REASON = "Workflow can't run: Duplicate node id: send";
    const refused = (over: Partial<TriggerActivationHealth> = {}) =>
      activation({
        kind: "webhook",
        trigger_type: "orchestr:webhook",
        status: "error",
        last_error: REASON,
        last_refused_at: new Date(Date.now() - 5 * 60_000).toISOString(),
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
      card([refused({ status: "idle", last_error: null, last_refused_at: null })]);

      expect(screen.getByText("Live")).toBeTruthy();
      expect(screen.queryByText(/refused/)).toBeNull();
    });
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
});
