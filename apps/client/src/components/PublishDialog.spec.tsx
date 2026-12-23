import { useState } from "react";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import PublishDialog from "@/components/PublishDialog";
import { toast } from "@/lib/toast";

vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock("@/components/DiffView", () => ({ default: () => <button type="button">Show the field diff</button> }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  publishWorkflow: vi.fn(),
}));

type Published = Awaited<ReturnType<typeof api.publishWorkflow>>;

function Checklist({ liveVersion = 2 }: { liveVersion?: number | null }) {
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

async function openByKeyboard(liveVersion?: number | null) {
  const user = userEvent.setup();
  render(<Checklist liveVersion={liveVersion} />);
  await user.tab();
  await user.keyboard("{Enter}");
  const dialog = screen.getByRole("dialog", { name: "Publish v3" });
  return { user, dialog, publish: within(dialog).getByRole("button", { name: "Publish v3" }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.publishWorkflow).mockReset();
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

  it("says it is done where there is nothing to warn of", async () => {
    vi.mocked(api.publishWorkflow).mockResolvedValueOnce({ live_version: 3, warnings: [] as api.SaveWarning[] } as Published);
    const { user } = await openByKeyboard();
    await user.keyboard("{Enter}");
    expect(toast.success).toHaveBeenCalledExactlyOnceWith("Published v3 — now live", expect.any(String));
    expect(toast.warning).not.toHaveBeenCalled();
  });
});
