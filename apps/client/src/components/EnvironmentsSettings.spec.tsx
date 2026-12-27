import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as envApi from "@/api/environments";
import * as variablesApi from "@/api/variables";
import EnvironmentsSettings from "@/components/EnvironmentsSettings";
import { alertsAdded } from "@/lib/alertsAdded.testing";
import { toast } from "@/lib/toast";
import { useOrgs } from "@/store/useOrgs";

vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listConnections: vi.fn(),
  listOrgs: vi.fn(),
}));

vi.mock("@/api/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof envApi>()),
  listEnvironments: vi.fn(),
  createEnvironment: vi.fn(),
  assignSlot: vi.fn(),
  emptySlot: vi.fn(),
  renameEnvironment: vi.fn(),
  deleteEnvironment: vi.fn(),
}));

vi.mock("@/api/variables", async (importOriginal) => ({
  ...(await importOriginal<typeof variablesApi>()),
  listVariables: vi.fn(),
}));

const listEnvironments = vi.mocked(envApi.listEnvironments);
const renameEnvironment = vi.mocked(envApi.renameEnvironment);
const deleteEnvironment = vi.mocked(envApi.deleteEnvironment);

const qa: envApi.Environment = { id: "e1", name: "qa", is_prod: false, slots: [], pointer_count: 1, trigger_count: 1 };

const moved: envApi.UrlChange = {
  workflow_id: "wf1",
  workflow_name: "Order intake",
  trigger: "webhook",
  from: "/api/hooks/wf1/qa",
  to: "/api/hooks/wf1/qa-two",
};

const zohoAs = (id: string, display_name: string) =>
  ({ id, provider: "zoho", display_name, auth_type: "token", status: "active", account: null }) as api.Connection;

const late: envApi.UrlChange = { ...moved, workflow_id: "wf2", workflow_name: "Late intake", from: "/api/hooks/wf2/qa", to: "/api/hooks/wf2/qa-two" };

async function renameTo(name: string): Promise<void> {
  await userEvent.click(await screen.findByRole("button", { name: "Rename qa" }));
  const input = screen.getByRole("textbox", { name: "Environment name" });
  await userEvent.clear(input);
  await userEvent.type(input, `${name}{Enter}`);
}

beforeEach(() => {
  useOrgs.setState({ orgs: [], loaded: false, activeOrgId: null });
  vi.mocked(api.listOrgs).mockResolvedValue({ orgs: [] });
  listEnvironments.mockReset().mockResolvedValue({ environments: [qa] });
  renameEnvironment.mockReset();
  deleteEnvironment.mockReset();
  vi.mocked(api.listConnections).mockResolvedValue({ connections: [] } as never);
  vi.mocked(variablesApi.listVariables).mockResolvedValue([]);
});

describe("the variables under the environments", () => {
  const desk: variablesApi.Variable = { name: "desk", type: "text", default_value: null, values: { e1: "the desk" } };

  it("have a column for each environment, which follows a rename", async () => {
    vi.mocked(variablesApi.listVariables).mockResolvedValue([desk]);
    renameEnvironment.mockResolvedValue();
    render(<EnvironmentsSettings />);
    const heads = async () => (await screen.findAllByRole("columnheader")).map((head) => head.textContent);
    expect(await heads()).toEqual(["Name", "Default", "qa"]);
    await userEvent.click(screen.getByRole("button", { name: "Rename qa" }));
    await userEvent.clear(screen.getByRole("textbox", { name: "Environment name" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Environment name" }), "uat{Enter}");
    await waitFor(async () => expect(await heads()).toEqual(["Name", "Default", "uat"]));
  });

  it("are read-only until the list says you act as an owner or admin", async () => {
    const answer = Promise.withResolvers<{ orgs: api.OrgSummary[] }>();
    vi.mocked(api.listOrgs).mockReturnValue(answer.promise);
    vi.mocked(variablesApi.listVariables).mockResolvedValue([desk]);
    useOrgs.setState({ activeOrgId: "o1" });
    render(<EnvironmentsSettings />);
    await screen.findByRole("rowheader", { name: /^desk/ });
    expect(screen.queryByRole("button", { name: "New variable" })).not.toBeInTheDocument();
    expect(screen.queryByText("Owners and admins change these.")).not.toBeInTheDocument();
    await act(async () => answer.resolve({ orgs: [{ id: "o1", name: "Acme", is_personal: false, role: "admin" } as api.OrgSummary] }));
    expect(screen.getByRole("button", { name: "New variable" })).toBeInTheDocument();
  });

  it.each([
    ["how many go with it", () => Promise.resolve([desk, { ...desk, name: "room", values: { e1: "" } }, { ...desk, name: "wing", values: { e2: "x" } }]), " Its 2 variable values go too."],
    ["the one that goes with it", () => Promise.resolve([desk]), " Its 1 variable value goes too."],
    ["nothing of them where it has none", () => Promise.resolve([{ ...desk, values: {} }]), ""],
    ["that they go when they couldn't be loaded", () => Promise.reject(new Error("HTTP 500")), " Its variable values go too."],
  ])("are said to go with a deleted environment: %s", async (_, load, words) => {
    listEnvironments.mockResolvedValue({ environments: [{ ...qa, pointer_count: 0, trigger_count: 0 }] });
    vi.mocked(variablesApi.listVariables).mockImplementation(load);
    render(<EnvironmentsSettings />);
    await userEvent.click(await screen.findByRole("button", { name: "Delete qa" }));
    expect(screen.getByRole("dialog")).toHaveAccessibleDescription(`No workflow runs in qa.${words}`);
  });
});

describe("EnvironmentsSettings list", () => {
  it("holds its Retry, reading Retrying…, while the list loads again, says so afresh when that fails, and hands focus to the list once it loads", async () => {
    const again = Promise.withResolvers<{ environments: envApi.Environment[] }>();
    const last = Promise.withResolvers<{ environments: envApi.Environment[] }>();
    listEnvironments
      .mockRejectedValueOnce(new Error("Can't reach the Sarati server."))
      .mockReturnValueOnce(again.promise)
      .mockReturnValueOnce(last.promise);
    const user = userEvent.setup();
    render(<EnvironmentsSettings />);
    const retry = await screen.findByRole("button", { name: "Retry" });
    act(() => retry.focus());
    const added = alertsAdded();

    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(listEnvironments).toHaveBeenCalledTimes(2);
    await act(async () => again.reject(new Error("Can't reach the Sarati server.")));
    expect(added).toEqual(["Can't reach the Sarati server."]);
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();

    await user.keyboard("{Enter}");
    await act(async () => last.resolve({ environments: [qa] }));
    const remove = screen.getByRole("button", { name: "Delete qa" });
    expect(document.activeElement).toContainElement(remove);
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
  });
});

describe("EnvironmentsSettings for someone in an organization", () => {
  const acme = (role: api.OrgRole): api.OrgSummary => ({ id: "org-a", name: "Acme", is_personal: false, role });
  const owners = () => screen.queryAllByRole("button", { name: /^(Rename|Delete) qa$|New environment|Assign/ });

  it.each<[api.OrgRole, boolean]>([
    ["member", false],
    ["admin", true],
    ["owner", true],
  ])("shows a %s an owner's buttons only once the organization says so: %s", async (role, may) => {
    useOrgs.setState({ activeOrgId: "org-a" });
    const answer = Promise.withResolvers<{ orgs: api.OrgSummary[] }>();
    vi.mocked(api.listOrgs).mockReturnValue(answer.promise);
    render(<EnvironmentsSettings />);
    expect(await screen.findByText("No accounts assigned yet.")).toBeInTheDocument();
    expect(owners()).toEqual([]);

    await act(async () => answer.resolve({ orgs: [acme(role)] }));
    expect(owners().length > 0).toBe(may);
    expect(screen.queryAllByText(/an owner or admin assigns them/)).toHaveLength(may ? 0 : 1);
  });

  it("has them in a personal workspace from the start", async () => {
    vi.mocked(api.listOrgs).mockReturnValue(new Promise(() => {}));
    render(<EnvironmentsSettings />);
    expect(await screen.findByRole("button", { name: "Delete qa" })).toBeInTheDocument();
  });
});

describe("EnvironmentsSettings asking before a delete", () => {
  it.each([
    [0, 0, "No workflow runs in qa."],
    [1, 0, "1 workflow stops running in qa."],
    [2, 1, "2 workflows stop running in qa, with 1 trigger."],
  ])("with %i workflows and %i triggers says what stops", async (pointer_count, trigger_count, words) => {
    listEnvironments.mockResolvedValue({ environments: [{ ...qa, pointer_count, trigger_count }] });
    render(<EnvironmentsSettings />);
    await userEvent.click(await screen.findByRole("button", { name: "Delete qa" }));
    expect(within(screen.getByRole("dialog", { name: "Delete qa?" })).getByText(words)).toBeInTheDocument();
  });
});

describe("EnvironmentsSettings rename", () => {
  it("lists the old and new URL of each webhook and chat a rename moves, and renames once that list is confirmed", async () => {
    renameEnvironment
      .mockRejectedValueOnce(new envApi.RenameMovesUrlsError("moves 1 URL", [moved]))
      .mockResolvedValueOnce(undefined);
    render(<EnvironmentsSettings />);

    await renameTo("qa-two");

    const dialog = await screen.findByRole("dialog", { name: "Rename qa to qa-two?" });
    expect(within(dialog).getByText("Order intake")).toBeInTheDocument();
    expect(within(dialog).getByText("· Incoming webhook")).toBeInTheDocument();
    expect(within(dialog).getByText("http://localhost:8001/api/hooks/wf1/qa")).toBeInTheDocument();
    expect(within(dialog).getByText("http://localhost:8001/api/hooks/wf1/qa-two")).toBeInTheDocument();
    expect(screen.getByText("qa", { selector: "span" })).toBeInTheDocument();
    expect(renameEnvironment).toHaveBeenLastCalledWith("e1", "qa-two", undefined);

    await userEvent.click(within(dialog).getByRole("button", { name: "Rename" }));

    expect(renameEnvironment).toHaveBeenLastCalledWith("e1", "qa-two", [moved]);
    expect(await screen.findByText("qa-two", { selector: "span" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rename qa-two" })).toHaveFocus();
  });

  it("leaves the environment as it was when the rename is cancelled, with focus back on its rename button", async () => {
    renameEnvironment.mockRejectedValueOnce(new envApi.RenameMovesUrlsError("moves 1 URL", [moved]));
    render(<EnvironmentsSettings />);

    await renameTo("qa-two");
    const dialog = await screen.findByRole("dialog", { name: "Rename qa to qa-two?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    expect(renameEnvironment).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText("qa", { selector: "span" })).toBeInTheDocument();
    expect(screen.queryByText("qa-two", { selector: "span" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rename qa" })).toHaveFocus();
  });

  it("asks again, with the full list, when more URLs changed after the user confirmed", async () => {
    renameEnvironment
      .mockRejectedValueOnce(new envApi.RenameMovesUrlsError("moves 1 URL", [moved]))
      .mockRejectedValueOnce(new envApi.RenameMovesUrlsError("now moves 2", [late, moved]));
    render(<EnvironmentsSettings />);

    await renameTo("qa-two");
    await userEvent.click(
      within(await screen.findByRole("dialog", { name: "Rename qa to qa-two?" })).getByRole("button", { name: "Rename" }),
    );

    const again = await screen.findByRole("dialog", { name: "Rename qa to qa-two?" });
    expect(within(again).getByText(/More trigger URLs change than the ones you confirmed/)).toBeInTheDocument();
    expect(within(again).getByText("Late intake")).toBeInTheDocument();
    expect(within(again).getByText("Order intake")).toBeInTheDocument();
    expect(screen.getByText("qa", { selector: "span" })).toBeInTheDocument();
  });
});

describe("EnvironmentsSettings delete", () => {
  it("shows the delete in progress and blocks a second one until it settles", async () => {
    let settle = (): void => undefined;
    deleteEnvironment.mockReturnValueOnce(
      new Promise((resolve) => (settle = () => resolve({ removed_pointers: 1, unbound_triggers: 1 }))),
    );
    render(<EnvironmentsSettings />);

    await userEvent.click(await screen.findByRole("button", { name: "Delete qa" }));
    await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete environment" }));

    expect(await screen.findByText(/Deleting — removing its triggers from their apps/)).toBeInTheDocument();
    const again = screen.getByRole("button", { name: "Delete qa" });
    expect(again).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(again);
    expect(screen.queryByRole("dialog")).toBeNull();
    listEnvironments.mockResolvedValue({ environments: [] });
    settle();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Delete qa" })).not.toBeInTheDocument());
    expect(deleteEnvironment).toHaveBeenCalledTimes(1);
  });
});

describe("EnvironmentsSettings: an account taken out of an environment", () => {
  it("is removed from it by the app's name, as the question, the refusal and the answer say", async () => {
    vi.mocked(envApi.emptySlot).mockRejectedValueOnce(new Error("Can't reach the Sarati server.")).mockResolvedValueOnce(undefined);
    listEnvironments.mockResolvedValue({
      environments: [
        {
          ...qa,
          slots: [{ app: "slack", connection_id: "c-1", account_label: "Acme", owner_user_id: "u1", owner_label: "nina@e2e.local", status: "active", status_reason: null, connected_at: null }],
        },
      ],
    });
    render(<EnvironmentsSettings />);
    const remove = async () => {
      await userEvent.click(await screen.findByRole("button", { name: "Remove the Slack account from qa" }));
      const question = screen.getByRole("dialog", { name: "Remove the Slack account from qa?" });
      expect(question).toHaveTextContent("The account itself stays in Default.");
      await userEvent.click(within(question).getByRole("button", { name: "Remove account" }));
    };

    await remove();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Couldn't remove the Slack account from qa", "Can't reach the Sarati server."));
    await remove();
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Removed the Slack account from qa"));
    expect(envApi.emptySlot).toHaveBeenLastCalledWith("e1", "slack");
  });
});

describe("EnvironmentsSettings: an account whose key nobody asked about", () => {
  const cannot = { checkable: false, never_checked: false };
  const notYet = { checkable: true, never_checked: true };
  const own = { id: "c-1", provider: "mailchimp", display_name: null, auth_type: "token", status: "active" };
  it.each([
    ["another member's that can't be checked", cannot, [], "Saved — its key can't be checked"],
    ["one's own that can't be checked", cannot, [{ ...own, ...cannot }], "Saved — its key can't be checked"],
    ["another member's not checked yet", notYet, [], "Saved — not checked yet"],
    ["one's own not checked yet", notYet, [{ ...own, ...notYet }], "Saved — not checked yet"],
  ])("is called saved, not connected: %s", async (_whose, says, connections, title) => {
    vi.mocked(api.listConnections).mockResolvedValue({ connections } as never);
    listEnvironments.mockResolvedValue({
      environments: [
        {
          ...qa,
          slots: [{ app: "mailchimp", connection_id: "c-1", account_label: "News", owner_user_id: "u1", owner_label: "nina@e2e.local", status: "active", status_reason: null, ...says, connected_at: null }],
        },
      ],
    });
    render(<EnvironmentsSettings />);
    expect(await screen.findByTitle(title)).toBeInTheDocument();
    expect(screen.queryByTitle("Connected and active")).not.toBeInTheDocument();
  });
});

describe("EnvironmentsSettings assign picker", () => {
  it("tells three accounts of one app apart by day and health, and asks about the one picked, not about the app twice", async () => {
    const airtable = (id: string, created_at: string, over: Partial<api.Connection> = {}) =>
      ({ id, provider: "airtable", display_name: null, auth_type: "token", status: "active", account: null, created_at, ...over }) as api.Connection;
    const connections = [
      airtable("c-1", "2026-12-20T12:00:00Z"),
      airtable("c-2", "2026-12-21T12:00:00Z", { status_reason: "This key couldn't be checked." }),
      airtable("c-3", "2026-12-22T12:00:00Z", { status: "failed", status_reason: "The app refuses this key — replace it with a new one." }),
    ];
    vi.mocked(api.listConnections).mockResolvedValue({ connections } as never);
    vi.mocked(envApi.assignSlot).mockResolvedValue({ replaced_connection_id: "c-1", also_in_environments: [] });
    listEnvironments.mockResolvedValue({
      environments: [
        {
          ...qa,
          slots: [{ app: "airtable", connection_id: "c-1", account_label: "airtable", owner_user_id: "u1", owner_label: "nina@e2e.local", status: "active", status_reason: null, connected_at: "2026-12-20T12:00:00Z" }],
        },
      ],
    });
    render(<EnvironmentsSettings />);

    const slot = await screen.findByTestId("slot-qa-airtable");
    expect(slot).toHaveTextContent("Airtableconnected Dec 20, 2026 by nina@e2e.local");
    await userEvent.click(within(slot).getByRole("button", { name: "Use another Airtable account in qa" }));
    const picker = await screen.findByRole("group", { name: "Assign Airtable in qa" });
    await within(picker).findByRole("button", { name: "Airtable · connected Dec 20, 2026" });
    const dotOf = (row: HTMLElement) => row.querySelector<HTMLElement>("[aria-hidden]")!.style.background;
    expect(dotOf(within(picker).getByRole("button", { name: /Dec 20, 2026/ }))).toBe("var(--orchestr-success)");
    expect(dotOf(within(picker).getByRole("button", { name: /Dec 22, 2026Failed · The app refuses this key — / }))).toBe("var(--orchestr-danger)");
    const unchecked = within(picker).getByRole("button", { name: /Dec 21, 2026This key couldn't be checked\./ });
    expect(dotOf(unchecked)).toBe("var(--orchestr-warning)");

    await userEvent.click(within(picker).getByRole("button", { name: /Dec 22, 2026/ }));
    const warned = screen.getByRole("dialog", { name: "Assign to qa?" });
    expect(warned).toHaveTextContent("in qa. The app refuses this key, so qa's Airtable steps will fail until it works again.");
    expect(within(warned).getByRole("button", { name: "Assign" })).toBeEnabled();
    await userEvent.click(within(warned).getByRole("button", { name: "Cancel" }));

    await userEvent.click(screen.getByRole("button", { name: "Use another Airtable account in qa" }));
    await userEvent.click(await screen.findByRole("button", { name: /Dec 21, 2026This key couldn't be checked\./ }));
    const question = screen.getByRole("dialog", { name: "Assign to qa?" });
    expect(question).not.toHaveTextContent("will fail");
    expect(question).toHaveTextContent("The account connected Dec 21, 2026 will handle Airtable in qa.");
    expect(question).toHaveTextContent("Replacing the account connected Dec 20, 2026 — qa runs will be affected.");
    await userEvent.click(within(question).getByRole("button", { name: "Assign" }));
    expect(envApi.assignSlot).toHaveBeenCalledWith("e1", "airtable", "c-2");
  });

  it("shows what another member's account left open as that member's own list does", async () => {
    listEnvironments.mockResolvedValue({
      environments: [
        {
          ...qa,
          slots: [
            {
              app: "airtable",
              connection_id: "c-sams",
              account_label: "airtable",
              owner_user_id: "u2",
              owner_label: "sam@e2e.local",
              status: "active",
              status_reason: "This key couldn't be checked.",
              connected_at: "2026-12-20T12:00:00Z",
            },
          ],
        },
      ],
    });
    render(<EnvironmentsSettings />);

    const slot = await screen.findByTestId("slot-qa-airtable");
    expect(slot).toHaveTextContent("connected Dec 20, 2026 by sam@e2e.localThis key couldn't be checked.");
    expect(slot.querySelector<HTMLElement>("[title=\"This key couldn't be checked.\"]")!.style.background).toBe("var(--orchestr-warning)");
  });

  it("sends a refused key's owner to a new one, everyone else to its owner, and says that another account is one", async () => {
    const REFUSED = "The app refuses this key — replace it with a new one.";
    const slot = (over: Partial<envApi.EnvironmentSlot>): envApi.EnvironmentSlot => ({
      app: "airtable",
      connection_id: "c-1",
      account_label: "airtable",
      owner_user_id: "u1",
      owner_label: "walker@example.com",
      status: "failed",
      status_reason: REFUSED,
      connected_at: "2026-12-20T12:00:00Z",
      pasted_key: true,
      ...over,
    });
    const own = { id: "c-1", provider: "airtable", display_name: null, auth_type: "token", status: "failed", status_reason: REFUSED, account: null } as api.Connection;
    vi.mocked(api.listConnections).mockResolvedValue({ connections: [own] } as never);
    listEnvironments.mockResolvedValue({ environments: [{ ...qa, slots: [slot({})] }] });
    const user = userEvent.setup();
    const mine = render(<EnvironmentsSettings />);
    const row = await screen.findByTestId("slot-qa-airtable");
    expect(row).not.toHaveTextContent("Ask ");
    expect(within(row).getByRole("button", { name: "Use another Airtable account in qa" })).toHaveTextContent("Use another account");
    await user.click(within(row).getByRole("button", { name: "Replace key of Airtable in qa" }));
    expect(await screen.findByRole("dialog", { name: "Replace Airtable key" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Close" }));
    await user.click(screen.getByRole("button", { name: "Use another Airtable account in qa" }));
    expect(await screen.findByText("No other Airtable account in Default yet.")).toBeInTheDocument();
    mine.unmount();

    for (const [over, says] of [
      [{ connection_id: "c-theirs" }, "Ask walker@example.com to replace it."],
      [{ connection_id: "c-theirs", owner_label: null }, null],
      [{ connection_id: "c-theirs", pasted_key: false }, null],
      [{ status: "active", status_reason: null }, null],
    ] as const) {
      listEnvironments.mockResolvedValue({ environments: [{ ...qa, slots: [slot(over)] }] });
      const { unmount } = render(<EnvironmentsSettings />);
      const shown = await screen.findByTestId("slot-qa-airtable");
      expect(within(shown).queryByRole("button", { name: /^Replace key/ })).toBeNull();
      if (says) expect(shown).toHaveTextContent(says);
      else expect(shown).not.toHaveTextContent("Ask ");
      unmount();
    }
  });

  it("offers only the accounts the service says serve the app, a family account included", async () => {
    const account = (id: string, provider: string) =>
      ({ id, provider, display_name: null, auth_type: "token", status: "active", account: null }) as api.Connection;
    const zoho = account("c-zoho", "zoho");
    listEnvironments.mockResolvedValue({
      environments: [
        {
          ...qa,
          slots: [
            {
              app: "zoho-crm",
              connection_id: "c-old",
              account_label: "old@e2e.local",
              owner_user_id: "u1",
              owner_label: "old@e2e.local",
              status: "expired",
              status_reason: null,
              connected_at: "2026-12-20T12:00:00Z",
            },
          ],
        },
      ],
    });
    vi.mocked(api.listConnections).mockImplementation((app?: string) =>
      Promise.resolve({ connections: app === "zoho-crm" ? [zoho] : [zoho, account("c-slack", "slack")] }),
    );
    render(<EnvironmentsSettings />);

    await userEvent.click(await screen.findByRole("button", { name: "Use another Zoho Crm account in qa" }));

    const picker = await screen.findByRole("group", { name: "Assign Zoho Crm in qa" });
    expect(await within(picker).findByText("Zoho")).toBeInTheDocument();
    expect(within(picker).queryByText("Slack")).not.toBeInTheDocument();
    expect(api.listConnections).toHaveBeenCalledWith("zoho-crm");
  });

  it("holds its Retry, reading Retrying…, while the accounts load again, says so afresh when that fails, and hands focus to them once they load", async () => {
    const zoho = { id: "c-zoho", provider: "zoho", display_name: null, auth_type: "token", status: "active", account: null } as api.Connection;
    listEnvironments.mockResolvedValue({
      environments: [
        {
          ...qa,
          slots: [{ app: "zoho-crm", connection_id: "c-old", account_label: "old@e2e.local", owner_user_id: "u1", owner_label: "old@e2e.local", status: "expired", status_reason: null, connected_at: "2026-12-20T12:00:00Z" }],
        },
      ],
    });
    const again = Promise.withResolvers<{ connections: api.Connection[] }>();
    const last = Promise.withResolvers<{ connections: api.Connection[] }>();
    const answers = [Promise.reject(new Error("Can't reach the Sarati server.")), again.promise, last.promise];
    answers[0]!.catch(() => undefined);
    vi.mocked(api.listConnections).mockImplementation((app?: string) =>
      app === "zoho-crm" ? answers.shift()! : Promise.resolve({ connections: [zoho] }),
    );
    const user = userEvent.setup();
    render(<EnvironmentsSettings />);
    await user.click(await screen.findByRole("button", { name: "Use another Zoho Crm account in qa" }));
    const picker = await screen.findByRole("group", { name: "Assign Zoho Crm in qa" });
    const retry = await within(picker).findByRole("button", { name: "Retry" });
    act(() => retry.focus());
    const added = alertsAdded();

    await user.keyboard("{Enter}");
    expect(within(picker).getByRole("button", { name: "Retrying…" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(answers).toEqual([last.promise]);
    await act(async () => again.reject(new Error("Can't reach the Sarati server.")));
    expect(added).toEqual(["Can't reach the Sarati server."]);
    expect(within(picker).getByRole("button", { name: "Retry" })).toHaveFocus();

    await user.keyboard("{Enter}");
    await act(async () => last.resolve({ connections: [zoho] }));
    const pick = within(picker).getByRole("button", { name: "Zoho" });
    expect(document.activeElement).toContainElement(pick);
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
    await user.tab();
    expect(pick).toHaveFocus();
  });

  it.each([
    ["answers", (late: PromiseWithResolvers<{ connections: api.Connection[] }>) => late.resolve({ connections: [zohoAs("c-old", "Stale account")] })],
    ["fails", (late: PromiseWithResolvers<{ connections: api.Connection[] }>) => late.reject(new Error("Can't reach the Sarati server."))],
  ])("keeps the accounts its latest ask listed when an earlier ask %s after it", async (_case, settleLate) => {
    vi.mocked(envApi.createEnvironment).mockResolvedValue(undefined);
    listEnvironments.mockResolvedValue({
      environments: [
        {
          ...qa,
          slots: [{ app: "zoho-crm", connection_id: "c-old", account_label: "old@e2e.local", owner_user_id: "u1", owner_label: "old@e2e.local", status: "expired", status_reason: null, connected_at: "2026-12-20T12:00:00Z" }],
        },
      ],
    });
    const early = Promise.withResolvers<{ connections: api.Connection[] }>();
    const latest = Promise.withResolvers<{ connections: api.Connection[] }>();
    const answers = [early.promise, latest.promise];
    vi.mocked(api.listConnections).mockImplementation((app?: string) =>
      app === "zoho-crm" ? answers.shift()! : Promise.resolve({ connections: [] }),
    );
    const user = userEvent.setup();
    render(<EnvironmentsSettings />);
    await user.click(await screen.findByRole("button", { name: "Use another Zoho Crm account in qa" }));
    const picker = await screen.findByRole("group", { name: "Assign Zoho Crm in qa" });

    await user.click(screen.getByTestId("env-new"));
    await user.keyboard("uat{Enter}");
    await waitFor(() => expect(answers).toEqual([]));
    await act(async () => latest.resolve({ connections: [zohoAs("c-new", "Current account")] }));
    await act(async () => settleLate(early));

    expect(within(picker).getByRole("button", { name: "Current account" })).toBeInTheDocument();
    expect(within(picker).queryByRole("button", { name: "Stale account" })).not.toBeInTheDocument();
    expect(within(picker).queryByRole("alert")).not.toBeInTheDocument();
  });
});
