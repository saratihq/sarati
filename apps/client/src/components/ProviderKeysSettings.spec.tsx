import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import ProviderKeysSettings from "@/components/ProviderKeysSettings";
import { PrimaryActionScope, usePagePrimary } from "@/components/ui/primary-action";
import { useOrgs } from "@/store/useOrgs";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listPlatformKeys: vi.fn(),
  setPlatformKey: vi.fn(),
  clearPlatformKey: vi.fn(),
}));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/useComposerAvailable", () => ({ refreshComposerAvailability: vi.fn() }));

const listPlatformKeys = vi.mocked(api.listPlatformKeys);
const setPlatformKey = vi.mocked(api.setPlatformKey);
const clearPlatformKey = vi.mocked(api.clearPlatformKey);

const ACME: api.OrgSummary = { id: "org_acme", name: "Acme", role: "member", is_personal: false };
const own_keys = () => <ProviderKeysSettings org={null} id="provider-keys" />;

const own = (present = false): api.PlatformKeyState => ({
  present,
  updated_at: present ? "2026-10-01T00:00:00.000Z" : null,
  managed_by_instance: false,
});
const instance: api.PlatformKeyState = { present: true, updated_at: null, managed_by_instance: true };

const perPerson = (): api.PlatformKeysResponse => ({
  keys: { composio_api_key: own(true), composio_webhook_secret: own(), anthropic_api_key: own() },
  scope: "user",
  can_manage: true,
  composio_usage: null,
});

const byInstance = (usage: Partial<api.ComposioUsage> = {}): api.PlatformKeysResponse => ({
  keys: { composio_api_key: instance, composio_webhook_secret: instance, anthropic_api_key: own() },
  scope: "user",
  can_manage: true,
  composio_usage: {
    actions_used: 37,
    actions_limit: 500,
    trigger_events: 0,
    resets_at: "2026-12-01T00:00:00.000Z",
    ...usage,
  },
});

const managedRow = () => screen.getByTestId("instance-composio");

beforeEach(() => {
  useOrgs.setState({ orgs: [], activeOrgId: null });
});

describe("ProviderKeysSettings", () => {
  it("on an instance that provides its Composio account, shows one row with nothing to enter, and how much is used", async () => {
    listPlatformKeys.mockResolvedValue(byInstance());
    render(own_keys());

    expect(await screen.findByText("Managed connections (Composio)")).toBeInTheDocument();
    const row = managedRow();
    expect(within(row).getByText("Provided by this instance")).toBeInTheDocument();
    expect(within(row).getByText("You've used 37 of 500 app actions this month · resets December 1 (UTC)")).toBeInTheDocument();
    expect(within(row).queryByRole("button")).not.toBeInTheDocument();
    expect(within(row).queryByRole("link")).not.toBeInTheDocument();
    expect(within(row).queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByText("Composio API key")).not.toBeInTheDocument();
    expect(screen.queryByText("Composio webhook secret")).not.toBeInTheDocument();
    expect(screen.getByText("Anthropic API key")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add key for the Anthropic API key" })).toBeInTheDocument();
  });

  it("warns once the month's actions are used up, naming when they come back", async () => {
    listPlatformKeys.mockResolvedValue(byInstance({ actions_used: 500, trigger_events: 3 }));
    render(own_keys());

    const line = await screen.findByText(
      "All 500 app actions used — steps on one-click accounts stop until December 1 (UTC).",
    );
    expect(line).toHaveStyle({ color: "var(--orchestr-warning)" });
    expect(screen.getByText("3 app trigger events received this month")).toBeInTheDocument();
  });

  it("says app actions are off when the instance allows none", async () => {
    listPlatformKeys.mockResolvedValue(byInstance({ actions_used: 0, actions_limit: 0 }));
    render(own_keys());

    expect(
      await screen.findByText("App actions are off on this instance — the count starts again December 1 (UTC)."),
    ).toBeInTheDocument();
  });

  it("without one, shows each Composio key as before, editable, with no usage line", async () => {
    listPlatformKeys.mockResolvedValue(perPerson());
    render(own_keys());

    expect(await screen.findByText("Composio API key")).toBeInTheDocument();
    expect(screen.getByText("Composio webhook secret")).toBeInTheDocument();
    expect(screen.queryByText("Managed connections (Composio)")).not.toBeInTheDocument();
    expect(screen.queryByText(/app actions/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Replace the Composio API key" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^Add key/ })).toHaveLength(2);
  });

  it("offers a retry when the keys can't be read, and shows them once they can", async () => {
    listPlatformKeys.mockRejectedValueOnce(new Error("The server is unreachable")).mockResolvedValue(byInstance());
    render(own_keys());

    expect(await screen.findByText("The server is unreachable")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /retry/i }));
    expect(await screen.findByText("Managed connections (Composio)")).toBeInTheDocument();
  });

  it("holds its Retry, reading Retrying…, while the keys load, then hands focus to the list they load into", async () => {
    listPlatformKeys.mockRejectedValueOnce(new Error("The server is unreachable"));
    const answer = Promise.withResolvers<api.PlatformKeysResponse>();
    const user = userEvent.setup();
    render(own_keys());

    listPlatformKeys.mockReturnValueOnce(answer.promise);
    (await screen.findByRole("button", { name: "Retry" })).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(listPlatformKeys).toHaveBeenCalledTimes(2);

    await act(async () => answer.resolve(perPerson()));
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
    expect(document.activeElement).toContainElement(screen.getByRole("button", { name: "Replace the Composio API key" }));
  });

  it("names each row's controls by its key, so no two share a name", async () => {
    listPlatformKeys.mockResolvedValue({
      ...perPerson(),
      keys: { composio_api_key: own(true), composio_webhook_secret: own(true), anthropic_api_key: own() },
    });
    render(own_keys());

    const section = await screen.findByRole("region", { name: "Provider keys" });
    await within(section).findByRole("button", { name: "Replace the Composio API key" });
    expect(within(section).getByRole("button", { name: "Remove the Composio API key" })).toHaveTextContent(/^Remove/);
    expect(within(section).getByRole("button", { name: "Replace the Composio webhook secret" })).toBeInTheDocument();
    expect(within(section).getByRole("button", { name: "Remove the Composio webhook secret" })).toBeInTheDocument();
    expect(within(section).getByRole("button", { name: "Add key for the Anthropic API key" })).toHaveTextContent(/^Add key/);
    const names = within(section)
      .getAllByRole("button")
      .map((b) => b.getAttribute("aria-label") ?? b.textContent);
    expect(new Set(names).size).toBe(names.length);
  });

  it("hands focus to the key's Add key once it is removed from the keyboard", async () => {
    listPlatformKeys.mockResolvedValueOnce(perPerson()).mockResolvedValueOnce({ ...perPerson(), keys: { ...perPerson().keys, composio_api_key: own() } });
    clearPlatformKey.mockResolvedValue({ secret_present: false });
    const user = userEvent.setup();
    render(own_keys());

    (await screen.findByRole("button", { name: "Remove the Composio API key" })).focus();
    await user.keyboard("{Enter}");
    await user.tab();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Remove the Composio API key" })).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Add key for the Composio API key" })).toHaveFocus());
  });

  it("shows a skeleton while the keys load, never an empty list", async () => {
    let answer: (r: api.PlatformKeysResponse) => void = () => undefined;
    listPlatformKeys.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    render(own_keys());

    expect(screen.getByRole("status", { name: "Loading the provider keys" })).toBeInTheDocument();
    answer(perPerson());
    expect(await screen.findByText("Composio API key")).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "Loading the provider keys" })).not.toBeInTheDocument();
  });
});

describe("ProviderKeysSettings: whose keys", () => {
  it("reads, sets and removes your own keys even while you work in an organization", async () => {
    useOrgs.setState({ orgs: [ACME], activeOrgId: ACME.id });
    api.setActiveOrgId(ACME.id);
    listPlatformKeys.mockResolvedValue(perPerson());
    setPlatformKey.mockResolvedValue({ secret_present: true });
    clearPlatformKey.mockResolvedValue({ secret_present: false });
    const user = userEvent.setup();
    render(own_keys());

    await user.click(await screen.findByRole("button", { name: "Add key for the Composio webhook secret" }));
    await user.type(screen.getByLabelText("Composio webhook secret"), "whsec_1{Enter}");
    await user.click(await screen.findByRole("button", { name: "Remove the Composio API key" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove" }));

    await waitFor(() => expect(clearPlatformKey).toHaveBeenCalledWith("composio_api_key", null));
    expect(listPlatformKeys).toHaveBeenCalledWith(null);
    expect(setPlatformKey).toHaveBeenCalledWith("composio_webhook_secret", "whsec_1", null);
    api.setActiveOrgId(null);
  });

  it("reads an organization's keys in that organization, and tells a member where their own are", async () => {
    listPlatformKeys.mockResolvedValue({ ...perPerson(), scope: "org", can_manage: false });
    render(<ProviderKeysSettings org={ACME} id="provider-keys" />);

    expect(await screen.findByText(/Only an owner or admin of Acme can change these\. Your own keys are under/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Keys" })).toHaveAttribute("href", "/settings/keys#provider-keys");
    expect(listPlatformKeys).toHaveBeenCalledWith("org_acme");
    expect(screen.queryByRole("button", { name: /Add key|Replace|Remove/ })).not.toBeInTheDocument();
    expect(screen.getByText(/Optional keys for Acme — everyone in it uses these/)).toBeInTheDocument();
  });
});

describe("ProviderKeysSettings: one blue button", () => {
  function PagePrimary() {
    return <button data-variant={usePagePrimary()}>Create key</button>;
  }

  it("takes the blue from the page's own primary while a key is being added, and hands it back on Escape", async () => {
    listPlatformKeys.mockResolvedValue(perPerson());
    const user = userEvent.setup();
    render(
      <PrimaryActionScope>
        <PagePrimary />
        {own_keys()}
      </PrimaryActionScope>,
    );
    const page = screen.getByRole("button", { name: "Create key" });
    expect(page).toHaveAttribute("data-variant", "ai");

    await user.click(await screen.findByRole("button", { name: "Add key for the Composio webhook secret" }));
    expect(page).toHaveAttribute("data-variant", "secondary");
    expect(screen.getByRole("button", { name: "Save" })).toHaveAttribute("data-variant", "ai");

    await user.keyboard("{Escape}");
    expect(page).toHaveAttribute("data-variant", "ai");
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add key for the Composio webhook secret" })).toHaveFocus();
  });
});

describe("ProviderKeysSettings: focus", () => {
  it("keeps focus in the key just opened when another key's form was open, and hands it back to that key's button when it closes", async () => {
    listPlatformKeys.mockResolvedValue({ ...perPerson(), keys: { composio_api_key: own(), composio_webhook_secret: own(), anthropic_api_key: own() } });
    const user = userEvent.setup();
    render(own_keys());

    await user.click(await screen.findByRole("button", { name: "Add key for the Composio API key" }));
    expect(screen.getByLabelText("Composio API key")).toHaveFocus();

    await user.click(screen.getByRole("button", { name: "Add key for the Anthropic API key" }));
    const anthropic = screen.getByLabelText("Anthropic API key");
    expect(anthropic).toHaveFocus();
    expect(screen.queryByLabelText("Composio API key")).not.toBeInTheDocument();
    await user.keyboard("sk-ant-x");
    expect(anthropic).toHaveValue("sk-ant-x");

    await user.keyboard("{Escape}");
    expect(screen.getByRole("button", { name: "Add key for the Anthropic API key" })).toHaveFocus();
  });

  it("keeps focus on Save while the key saves and once that fails, holding Cancel too, so Escape still closes it", async () => {
    listPlatformKeys.mockResolvedValue(perPerson());
    const saving = Promise.withResolvers<{ secret_present: boolean }>();
    setPlatformKey.mockReturnValueOnce(saving.promise);
    const user = userEvent.setup();
    render(own_keys());

    await user.click(await screen.findByRole("button", { name: "Add key for the Anthropic API key" }));
    await user.keyboard("sk-ant-x");
    act(() => screen.getByRole("button", { name: "Save" }).focus());
    await user.keyboard("{Enter}");
    const busy = screen.getByRole("button", { name: "Saving…" });
    expect(busy).toHaveFocus();
    expect(busy).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Cancel" })).not.toHaveAttribute("aria-busy");
    await user.keyboard("{Escape}");
    expect(screen.getByLabelText("Anthropic API key")).toBeInTheDocument();

    await act(async () => saving.reject(new Error("Service unavailable")));
    expect(screen.getByRole("button", { name: "Save" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByLabelText("Anthropic API key")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add key for the Anthropic API key" })).toHaveFocus();
  });

  it("leaves the key you opened while another was saving open, with focus and your typing in it, when that save finishes", async () => {
    listPlatformKeys.mockResolvedValue({ ...perPerson(), keys: { composio_api_key: own(), composio_webhook_secret: own(), anthropic_api_key: own() } });
    const saving = Promise.withResolvers<{ secret_present: boolean }>();
    setPlatformKey.mockReturnValueOnce(saving.promise);
    const user = userEvent.setup();
    render(own_keys());

    await user.click(await screen.findByRole("button", { name: "Add key for the Composio API key" }));
    await user.type(screen.getByLabelText("Composio API key"), "ak_1{Enter}");
    expect(screen.getByRole("button", { name: "Saving…" })).toHaveAttribute("aria-busy", "true");
    await user.click(screen.getByRole("button", { name: "Add key for the Anthropic API key" }));
    await user.keyboard("sk-ant-x");

    await act(async () => saving.resolve({ secret_present: true }));
    await waitFor(() => expect(listPlatformKeys).toHaveBeenCalledTimes(2));
    const anthropic = screen.getByLabelText("Anthropic API key");
    expect(anthropic).toHaveFocus();
    expect(anthropic).toHaveValue("sk-ant-x");
    expect(setPlatformKey).toHaveBeenCalledWith("composio_api_key", "ak_1", null);
  });
});
