import { render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import LegacyOrganizationSettings from "@/components/LegacyOrganizationSettings";
import { useOrgs } from "@/store/useOrgs";

const replace = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace }) }));
vi.mock("@/api/client", async (importOriginal) => ({ ...(await importOriginal<typeof api>()), listOrgs: vi.fn() }));

const P: api.OrgSummary = { id: "org-p", name: "Me", is_personal: true, role: "owner" };
const A: api.OrgSummary = { id: "org-a", name: "Acme", is_personal: false, role: "member" };

function storedWorkspace(orgId: string | null) {
  api.setActiveOrgId(orgId);
  useOrgs.setState({ orgs: [], loaded: false, activeOrgId: orgId });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.listOrgs).mockResolvedValue({ orgs: [P, A] });
});

afterEach(() => {
  api.setActiveOrgId(null);
});

describe("LegacyOrganizationSettings: the old /settings/organization", () => {
  it("lands on the page of the organization you're working in", async () => {
    storedWorkspace("org-a");
    render(<LegacyOrganizationSettings />);

    await waitFor(() => expect(replace).toHaveBeenCalledWith("/settings/organizations/org-a"));
  });

  it("lands on Profile from your personal workspace", async () => {
    storedWorkspace(null);
    render(<LegacyOrganizationSettings />);

    await waitFor(() => expect(replace).toHaveBeenCalledWith("/settings"));
  });

  it("lands on Profile when the organization you were working in is no longer yours", async () => {
    storedWorkspace("org-gone");
    render(<LegacyOrganizationSettings />);

    await waitFor(() => expect(replace).toHaveBeenCalledWith("/settings"));
  });
});
