import { useRef, useState } from "react";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as envApi from "@/api/environments";
import PromoteDialog from "@/components/PromoteDialog";
import { toast } from "@/lib/toast";

vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock("@/components/DiffView", () => ({ default: () => <button type="button">Show the field diff</button> }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  promoteToEnvironment: vi.fn(),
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
type Promoted = Awaited<ReturnType<typeof api.promoteToEnvironment>>;

function VersionCard({ current = 2 }: { current?: number | null }) {
  const [menu, setMenu] = useState(false);
  const [open, setOpen] = useState(false);
  const promoteMenu = useRef<HTMLButtonElement>(null);
  return (
    <section aria-label="v3">
      <button type="button" ref={promoteMenu} aria-haspopup="menu" onClick={() => setMenu(true)}>
        Promote
      </button>
      {menu && (
        <button
          type="button"
          onClick={() => {
            setMenu(false);
            setOpen(true);
          }}
        >
          staging
        </button>
      )}
      {open && (
        <PromoteDialog
          workflowId="wf-1"
          environment={{ id: "env-staging", name: "staging" }}
          targetVersion={3}
          targetVersionId="v-3"
          currentVersion={current}
          currentVersionId={current === null ? null : "v-2"}
          onClose={() => setOpen(false)}
          onPromoted={() => setOpen(false)}
          onNotFound={() => setOpen(false)}
          returnFocusTo={() => promoteMenu.current}
        />
      )}
    </section>
  );
}

async function openByKeyboard(current?: number | null) {
  const user = userEvent.setup();
  render(<VersionCard current={current} />);
  await user.tab();
  await user.keyboard("{Enter}");
  await user.tab();
  await user.keyboard("{Enter}");
  const dialog = screen.getByRole("dialog", { name: "Promote v3 to staging" });
  return { user, dialog, promote: await within(dialog).findByRole("button", { name: "Promote to staging" }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.promoteToEnvironment).mockReset();
  vi.mocked(envApi.getEnvironmentReadiness).mockResolvedValue(READY);
});

describe("PromoteDialog", () => {
  it("leads with one brand-blue Promote, with focus on it as it opens though the menu entry that opened it is gone", async () => {
    const { promote } = await openByKeyboard();

    expect(promote).toHaveAttribute("data-variant", "ai");
    expect(promote).toHaveFocus();
  });

  it("shows the change from what staging runs in the wide dialog, scrolling as a Changes region the keyboard reaches", async () => {
    const { user, dialog, promote } = await openByKeyboard();
    const changes = within(dialog).getByRole("region", { name: "Changes" });

    expect(dialog).toHaveClass("max-w-[560px]", "max-h-[85vh]");
    expect(changes).toHaveClass("overflow-y-auto");
    expect(changes).toContainElement(within(dialog).getByRole("button", { name: "Show the field diff" }));
    expect(promote).toHaveFocus();
    await user.tab();
    expect(changes).toHaveFocus();
  });

  it("stays narrow, with nothing to scroll, when staging runs nothing yet", async () => {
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

  it("reads Promoting… while it runs, keeping focus on it and taking no Escape", async () => {
    const held = Promise.withResolvers<Promoted>();
    vi.mocked(api.promoteToEnvironment).mockReturnValue(held.promise);
    const { user, dialog } = await openByKeyboard();

    await user.keyboard("{Enter}");
    const promoting = within(dialog).getByRole("button", { name: "Promoting…" });
    expect(promoting).toHaveFocus();
    expect(promoting).toHaveAttribute("aria-busy", "true");
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog", { name: "Promote v3 to staging" })).toBeInTheDocument();
    expect(promoting).toHaveFocus();
  });

  it("stays open with focus on Promote when it fails", async () => {
    vi.mocked(api.promoteToEnvironment).mockRejectedValue(new Error("Service unavailable"));
    const { user, promote } = await openByKeyboard();

    await user.keyboard("{Enter}");
    expect(screen.getByRole("dialog", { name: "Promote v3 to staging" })).toBeInTheDocument();
    expect(promote).toHaveFocus();
  });

  it("hands focus back to the version's Promote menu once promoted", async () => {
    const held = Promise.withResolvers<Promoted>();
    vi.mocked(api.promoteToEnvironment).mockReturnValue(held.promise);
    const { user } = await openByKeyboard();

    await user.keyboard("{Enter}");
    await act(async () => held.resolve({ environment: "staging", version_number: 3 } as Promoted));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Promote" })).toHaveFocus();
  });

  it("says what the service warned of in place of the plain message", async () => {
    const done = { environment: "staging", version_number: 3 } as Promoted;
    const message = '"Send mail" can\'t run, because its id, "trigger", is the name every run keeps the trigger\'s data under.';
    vi.mocked(api.promoteToEnvironment).mockResolvedValueOnce({ ...done, warnings: [{ code: "reserved_node_id", message }] });
    const { user } = await openByKeyboard();
    await user.keyboard("{Enter}");
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith("staging runs v3, with a warning", message);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("says it is done where there is nothing to warn of", async () => {
    vi.mocked(api.promoteToEnvironment).mockResolvedValueOnce({ environment: "staging", version_number: 3, warnings: [] as api.SaveWarning[] } as Promoted);
    const { user } = await openByKeyboard();
    await user.keyboard("{Enter}");
    expect(toast.success).toHaveBeenCalledExactlyOnceWith("staging runs v3", expect.any(String));
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("says that a switched-off workflow stays off", async () => {
    vi.mocked(api.promoteToEnvironment).mockResolvedValueOnce({
      environment: "staging",
      version_number: 3,
      switched_off: true,
      triggers: [],
    } as unknown as Promoted);
    const { user } = await openByKeyboard();
    await user.keyboard("{Enter}");
    expect(toast.success).toHaveBeenCalledExactlyOnceWith(
      "Promoted v3 to staging, still off",
      "Nothing starts it until it is switched on.",
    );
  });

  it("warns with the reason when the environment's trigger isn't listening", async () => {
    const reason = "HTTP 404: the address answered with a web page, not with data";
    const triggers = [
      { environment: "staging", active: true, listening: false, status: "error", last_error: reason } as api.TriggerActivationHealth,
    ];
    vi.mocked(api.promoteToEnvironment).mockResolvedValueOnce({ environment: "staging", version_number: 3, triggers } as Promoted);
    const { user } = await openByKeyboard();
    await user.keyboard("{Enter}");
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
      "staging runs v3, but its trigger isn't listening",
      reason,
    );
    expect(toast.success).not.toHaveBeenCalled();
  });
});
