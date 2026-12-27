import { useState } from "react";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as envApi from "@/api/environments";
import PublishDialog from "@/components/PublishDialog";
import { toast } from "@/lib/toast";

vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock("@/components/DiffView", () => ({ default: () => <button type="button">Show the field diff</button> }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  publishWorkflow: vi.fn(),
}));
vi.mock("@/api/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof envApi>()),
  listEnvironments: vi.fn(),
  getEnvironmentReadiness: vi.fn(),
}));

const READY: envApi.EnvironmentReadiness = {
  environment: { id: "env-prod", name: "production" },
  version_id: "v-3",
  version_number: 3,
  refusal: null,
  accounts_missing: [],
  variables_missing: [],
  code_steps_with_variables: [],
  accounts: [],
  may_assign: true,
  shared: false,
};
type Published = Awaited<ReturnType<typeof api.publishWorkflow>>;

function Checklist({ liveVersion = 2, off = false }: { liveVersion?: number | null; off?: boolean }) {
  const [open, setOpen] = useState(false);
  const [live, setLive] = useState(false);
  return (
    <section aria-label="Set up">
      {!live && (
        <button type="button" onClick={() => setOpen(true)}>
          Publish
        </button>
      )}
      {open && (
        <PublishDialog
          workflowId="wf-1"
          liveVersion={liveVersion}
          liveVersionId={liveVersion === null ? null : "v-live"}
          latestVersion={3}
          latestVersionId="v-3"
          off={off}
          onClose={() => setOpen(false)}
          onPublished={() => {
            setOpen(false);
            setLive(true);
          }}
        />
      )}
    </section>
  );
}

async function openByKeyboard(liveVersion?: number | null, off = false) {
  const user = userEvent.setup();
  render(<Checklist liveVersion={liveVersion} off={off} />);
  await user.tab();
  await user.keyboard("{Enter}");
  const dialog = screen.getByRole("dialog", { name: "Publish v3" });
  return { user, dialog, publish: await within(dialog).findByRole("button", { name: "Publish v3" }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.publishWorkflow).mockReset();
  vi.mocked(envApi.listEnvironments).mockResolvedValue({ environments: [{ id: "env-prod", is_prod: true } as envApi.Environment] });
  vi.mocked(envApi.getEnvironmentReadiness).mockResolvedValue(READY);
});

describe("PublishDialog", () => {
  it("leads with one brand-blue Publish, with focus on it as it opens", async () => {
    const { publish } = await openByKeyboard();

    expect(publish).toHaveAttribute("data-variant", "ai");
    expect(publish).toHaveFocus();
  });

  it("shows the change from live in the wide dialog, scrolling as a Changes region the keyboard reaches", async () => {
    const { user, dialog, publish } = await openByKeyboard();
    const changes = within(dialog).getByRole("region", { name: "Changes" });

    expect(dialog).toHaveClass("max-w-[560px]", "max-h-[85vh]");
    expect(changes).toHaveClass("overflow-y-auto");
    expect(changes).toContainElement(within(dialog).getByRole("button", { name: "Show the field diff" }));
    expect(publish).toHaveFocus();
    await user.tab();
    expect(changes).toHaveFocus();
  });

  it("stays narrow, with nothing to scroll, for a first publish", async () => {
    const { dialog } = await openByKeyboard(null);

    expect(dialog).toHaveClass("max-w-[400px]");
    expect(within(dialog).queryByRole("region")).not.toBeInTheDocument();
  });

  it("keeps Tab and Shift+Tab inside, through the diff it shows", async () => {
    const { user, dialog } = await openByKeyboard();

    for (const shift of [false, false, false, false, true, true, true]) {
      await user.tab({ shift });
      expect(dialog).toContainElement(document.activeElement as HTMLElement);
    }
  });

  it("reads Publishing… while it runs, keeping focus on it and taking no Escape", async () => {
    const held = Promise.withResolvers<Published>();
    vi.mocked(api.publishWorkflow).mockReturnValue(held.promise);
    const { user, dialog } = await openByKeyboard();

    await user.keyboard("{Enter}");
    const publishing = within(dialog).getByRole("button", { name: "Publishing…" });
    expect(publishing).toHaveFocus();
    expect(publishing).toHaveAttribute("aria-busy", "true");
    expect(publishing).not.toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Escape}");
    await user.keyboard("{Enter}");
    expect(screen.getByRole("dialog", { name: "Publish v3" })).toBeInTheDocument();
    expect(publishing).toHaveFocus();
    expect(api.publishWorkflow).toHaveBeenCalledTimes(1);
  });

  it("stays open with focus on Publish when it fails", async () => {
    vi.mocked(api.publishWorkflow).mockRejectedValue(new Error("Service unavailable"));
    const { user, publish } = await openByKeyboard();

    await user.keyboard("{Enter}");
    expect(screen.getByRole("dialog", { name: "Publish v3" })).toBeInTheDocument();
    expect(publish).toHaveFocus();
    expect(publish).not.toHaveAttribute("aria-busy");
  });

  it("hands focus to the section it was opened in once published, its Publish gone", async () => {
    const held = Promise.withResolvers<Published>();
    vi.mocked(api.publishWorkflow).mockReturnValue(held.promise);
    const { user } = await openByKeyboard(null);

    await user.keyboard("{Enter}");
    await act(async () => held.resolve({ live_version: 3 } as Published));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Set up" })).toHaveFocus();
  });

  it("says what the service warned of in place of the plain message", async () => {
    const done = { live_version: 3 } as Published;
    const message = '"Send mail" can\'t run, because its id, "trigger", is the name every run keeps the trigger\'s data under.';
    vi.mocked(api.publishWorkflow).mockResolvedValueOnce({ ...done, warnings: [{ code: "reserved_node_id", message }] });
    const { user } = await openByKeyboard();
    await user.keyboard("{Enter}");
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith("v3 is live, with a warning", message);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("hands on all it warned of, not only the first", async () => {
    const warnings = ["One fails.", "Two fails."].map((message) => ({ code: "fails_on_one_click", message }));
    vi.mocked(api.publishWorkflow).mockResolvedValueOnce({ live_version: 3, warnings } as Published);
    const { user } = await openByKeyboard();
    await user.keyboard("{Enter}");
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith("v3 is live, with a warning", "One fails. (+1 more)", ["One fails.", "Two fails."]);
  });

  it("says it is done where there is nothing to warn of", async () => {
    vi.mocked(api.publishWorkflow).mockResolvedValueOnce({ live_version: 3, warnings: [] as api.SaveWarning[] } as Published);
    const { user } = await openByKeyboard();
    await user.keyboard("{Enter}");
    expect(toast.success).toHaveBeenCalledExactlyOnceWith("Published v3 — now live", expect.any(String));
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it.each([2, null])("says before and after that a switched-off workflow stays off, with v%s live", async (liveVersion) => {
    vi.mocked(api.publishWorkflow).mockResolvedValueOnce({ live_version: 3, switched_off: true, triggers: [] } as unknown as Published);
    const { user, dialog } = await openByKeyboard(liveVersion, true);
    expect(dialog).toHaveTextContent("Nothing starts it until it is switched on.");
    expect(dialog).not.toHaveTextContent("immediately");
    await user.keyboard("{Enter}");
    expect(toast.success).toHaveBeenCalledExactlyOnceWith("Published v3, still off", "Nothing starts it until it is switched on.");
  });

  describe("the trigger of the version", () => {
    const activation = (over: Partial<api.TriggerActivationHealth>): api.TriggerActivationHealth => ({
      environment: "production",
      environment_id: "env-1",
      trigger_type: "rss.new-item",
      kind: "polling",
      active: true,
      held_back_by_slot: false,
      listening: true,
      status: "idle",
      last_polled_at: null,
      last_error: null,
      last_refused_at: null,
      more_waiting: false,
      left_out: null,
      updated_at: null,
      trouble: null,
      ...over,
    });
    const trouble = (kind: api.TriggerTrouble["kind"], fix: api.TriggerTrouble["fix"] = "trigger"): api.TriggerTrouble => ({
      kind,
      fix,
      since: null,
      since_at_least: false,
      lasting: false,
    });
    const publish = async (triggers: api.TriggerActivationHealth[] | null, warnings: api.SaveWarning[] = []) => {
      vi.mocked(api.publishWorkflow).mockResolvedValueOnce({ live_version: 3, warnings, triggers } as Published);
      const { user } = await openByKeyboard();
      await user.keyboard("{Enter}");
    };
    const reason = "HTTP 404: the address answered with a web page, not with data";
    const deaf = activation({ listening: false, status: "error", last_error: reason, trouble: trouble("not_listening") });

    it("warns with the reason, and never says that triggers use it, when it isn't listening", async () => {
      await publish([deaf]);
      expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
        "v3 is live, but its trigger isn't listening",
        reason,
      );
      expect(toast.success).not.toHaveBeenCalled();
    });

    it("gives the reason its environment's account holds it back for as it stands", async () => {
      await publish([activation({ listening: false, held_back_by_slot: true, last_error: "production has no slack account", trouble: trouble("not_listening", "account") })]);
      expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
        "v3 is live, but its trigger isn't listening",
        "production has no slack account",
      );
    });

    it("warns when its last check failed, whichever version was live then", async () => {
      await publish([activation({ status: "error", last_error: reason, trouble: trouble("failing") })]);
      expect(toast.warning).toHaveBeenCalledExactlyOnceWith("v3 is live, but its trigger is failing", reason);
    });

    it("says both when the service warned too", async () => {
      await publish([deaf], [{ code: "reserved_node_id", message: "A step can't run." }]);
      expect(toast.warning).toHaveBeenCalledTimes(2);
      expect(toast.warning).toHaveBeenCalledWith("v3 is live, with a warning", "A step can't run.");
    });

    it.each([
      ["uses it too when it listens", [activation({})], "Runs and triggers now use this version."],
      ["uses it too when it only waits for room", [activation({ status: "at_run_limit", last_error: "full", trouble: trouble("waiting", null) })], "Runs and triggers now use this version."],
      ["is left out when there is none to set up", [], "Runs use this version now."],
      ["is still being set up", null, "Runs use this version now. Its trigger is still being set up."],
    ])("%s", async (_, triggers, note) => {
      await publish(triggers);
      expect(toast.success).toHaveBeenCalledExactlyOnceWith("Published v3 — now live", note);
      expect(toast.warning).not.toHaveBeenCalled();
    });
  });
});
