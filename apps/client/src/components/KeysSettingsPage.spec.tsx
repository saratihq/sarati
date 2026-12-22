import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import KeysSettingsPage from "@/components/KeysSettingsPage";
import { useOrgs } from "@/store/useOrgs";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listOrgs: vi.fn(),
  listPlatformKeys: vi.fn(),
  setPlatformKey: vi.fn(),
  clearPlatformKey: vi.fn(),
  listApiKeys: vi.fn(),
  listConnectedAgents: vi.fn(),
}));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/useComposerAvailable", () => ({ refreshComposerAvailability: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

const PERSONAL: api.OrgSummary = { id: "org_me", name: "Me", is_personal: true, role: "owner" };
const ACME: api.OrgSummary = { id: "org_acme", name: "Acme", is_personal: false, role: "owner" };

const key = (present: boolean): api.PlatformKeyState => ({
  present,
  updated_at: present ? "2026-10-01T00:00:00.000Z" : null,
  managed_by_instance: false,
});

beforeEach(() => {
  api.setActiveOrgId(ACME.id);
  useOrgs.setState({ orgs: [PERSONAL, ACME], loaded: true, activeOrgId: ACME.id });
  vi.mocked(api.listOrgs).mockResolvedValue({ orgs: [PERSONAL, ACME] });
  vi.mocked(api.listApiKeys).mockResolvedValue({ api_keys: [], grantable_scopes: ["workflow:read"] });
  vi.mocked(api.listConnectedAgents).mockResolvedValue({ connected_agents: [] });
  vi.mocked(api.listPlatformKeys).mockResolvedValue({
    keys: { composio_api_key: key(true), composio_webhook_secret: key(false), anthropic_api_key: key(false) },
    scope: "user",
    can_manage: true,
    composio_usage: null,
  });
  vi.mocked(api.setPlatformKey).mockResolvedValue({ secret_present: true });
  vi.mocked(api.clearPlatformKey).mockResolvedValue({ secret_present: false });
});

afterEach(() => {
  api.setActiveOrgId(null);
});

describe("KeysSettingsPage", () => {
  it("reads, sets and removes your own provider keys while you work in an organization, never that organization's", async () => {
    const user = userEvent.setup();
    render(<KeysSettingsPage />);

    const section = await screen.findByRole("region", { name: "Provider keys" });
    expect(within(section).getByText(/^Optional keys of your own/)).toBeInTheDocument();
    expect(within(section).queryByText(/Acme/)).not.toBeInTheDocument();

    await user.click(await within(section).findByRole("button", { name: "Add key for the Composio webhook secret" }));
    await user.type(within(section).getByLabelText("Composio webhook secret"), "whsec_1{Enter}");
    await user.click(await within(section).findByRole("button", { name: "Remove the Composio API key" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove" }));

    await waitFor(() => expect(api.clearPlatformKey).toHaveBeenCalledWith("composio_api_key", null));
    expect(api.setPlatformKey).toHaveBeenCalledWith("composio_webhook_secret", "whsec_1", null);
    expect(api.listPlatformKeys).toHaveBeenCalledWith(null);
    expect(vi.mocked(api.listPlatformKeys).mock.calls.every(([workspace]) => workspace === null)).toBe(true);
  });
});
