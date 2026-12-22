import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import AgentConsentPage from "@/components/AgentConsentPage";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  readAgentRequest: vi.fn(),
  approveAgentRequest: vi.fn(),
  denyAgentRequest: vi.fn(),
  listOrgs: vi.fn(),
  getLocalAuthStatus: vi.fn(),
  authMe: vi.fn(),
  reverifyPassword: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

const readAgentRequest = vi.mocked(api.readAgentRequest);
const approveAgentRequest = vi.mocked(api.approveAgentRequest);
const denyAgentRequest = vi.mocked(api.denyAgentRequest);
const listOrgs = vi.mocked(api.listOrgs);
const reverifyPassword = vi.mocked(api.reverifyPassword);

const PERSONAL: api.OrgSummary = { id: "org_me", name: "Me", is_personal: true, role: "owner" };
const ACME: api.OrgSummary = { id: "org_acme", name: "Acme", is_personal: false, role: "member" };
const REQUEST: api.AgentRequest = {
  client_id: "8b1f2d0e-0000-4000-8000-000000000001",
  client_name: "Claude Code",
  redirect_host: "127.0.0.1",
  expires_at: "2026-12-22T12:30:00.000Z",
};
const BACK = "http://127.0.0.1:53123/callback?code=sac_x&state=s&iss=https%3A%2F%2Fsarati.example";

const realLocation = window.location;
let navigatedTo: string[];

function at(path: string) {
  window.history.replaceState(null, "", path);
}

beforeEach(() => {
  navigatedTo = [];
  // jsdom's assign refuses to navigate, so the page's address is read through to the real one and only assign is caught.
  Object.defineProperty(window, "location", {
    configurable: true,
    value: {
      get origin() {
        return realLocation.origin;
      },
      get href() {
        return realLocation.href;
      },
      get pathname() {
        return realLocation.pathname;
      },
      get search() {
        return realLocation.search;
      },
      get hash() {
        return realLocation.hash;
      },
      assign: (url: string) => void navigatedTo.push(url),
    },
  });
  writeLocalSession("a-sarati-session", new Date(Date.now() + 3_600_000).toISOString());
  readAgentRequest.mockResolvedValue(REQUEST);
  listOrgs.mockResolvedValue({ orgs: [PERSONAL, ACME] });
  approveAgentRequest.mockResolvedValue({ redirect_to: BACK });
  denyAgentRequest.mockResolvedValue({ redirect_to: `${BACK.split("?")[0]}?error=access_denied` });
  at("/oauth/authorize?request=h1");
});

afterEach(() => {
  Object.defineProperty(window, "location", { configurable: true, value: realLocation });
  clearLocalSession();
  at("/");
});

const approve = () => screen.getByRole("button", { name: "Approve" });

describe("AgentConsentPage: the request", () => {
  it("shows the agent's own name as not verified, where it returns you, and both choices, building first, in your personal workspace", async () => {
    render(<AgentConsentPage />);

    expect(await screen.findByRole("heading", { name: "Let an agent use Sarati?" })).toBeInTheDocument();
    expect(screen.getByText("Claude Code")).toBeInTheDocument();
    expect(screen.getByText("Name not verified")).toBeInTheDocument();
    expect(screen.getByText("Returns you to this computer (127.0.0.1)")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /Build with an agent/ })).toBeChecked();
    expect(screen.getByRole("radio", { name: /Only call my workflow tools/ })).not.toBeChecked();
    const workspace = screen.getByRole("combobox", { name: "In which workspace?" });
    expect(workspace).toHaveValue(PERSONAL.id);
    expect(within(workspace).getAllByRole("option").map((o) => o.textContent)).toEqual(["Personal", "Acme"]);
    expect(approve()).toHaveAttribute("data-variant", "ai");
    expect(readAgentRequest).toHaveBeenCalledWith("h1");
  });

  it("approves with the choice's own scopes in the workspace picked, then sends the browser back to the agent", async () => {
    const user = userEvent.setup();
    render(<AgentConsentPage />);

    await user.click(await screen.findByRole("radio", { name: /Only call my workflow tools/ }));
    await user.selectOptions(screen.getByRole("combobox", { name: "In which workspace?" }), ACME.id);
    await user.click(approve());

    expect(approveAgentRequest).toHaveBeenCalledWith("h1", ["workflow:invoke"], ACME.id);
    expect(await screen.findByRole("heading", { name: "Approved" })).toBeInTheDocument();
    expect(navigatedTo).toEqual([BACK]);
  });

  it("denies, sending the browser back with the refusal", async () => {
    const user = userEvent.setup();
    render(<AgentConsentPage />);

    await user.click(await screen.findByRole("button", { name: "Deny" }));

    expect(denyAgentRequest).toHaveBeenCalledWith("h1");
    expect(approveAgentRequest).not.toHaveBeenCalled();
    expect(await screen.findByRole("heading", { name: "Denied" })).toBeInTheDocument();
    expect(navigatedTo).toEqual(["http://127.0.0.1:53123/callback?error=access_denied"]);
  });

  it("says why an approval failed and stays to try again", async () => {
    const user = userEvent.setup();
    approveAgentRequest.mockRejectedValueOnce(new api.ApiError("Not a member of this organization", 403));
    render(<AgentConsentPage />);

    await user.click(await screen.findByRole("button", { name: "Approve" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Not a member of this organization");
    expect(navigatedTo).toEqual([]);
    expect(approve()).toBeEnabled();
  });

  it("says the request has ended when it was answered or waited too long", async () => {
    readAgentRequest.mockRejectedValueOnce(new api.ApiError("This request has ended.", 404, "request_ended", { code: "request_ended" }));
    render(<AgentConsentPage />);

    expect(await screen.findByRole("heading", { name: "This request has ended" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go to Sarati" })).toHaveAttribute("href", "/");
  });

  it("offers Retry when the request can't load, then shows it", async () => {
    const user = userEvent.setup();
    readAgentRequest.mockRejectedValueOnce(new Error("Can't reach the Sarati server."));
    render(<AgentConsentPage />);

    await user.click(await screen.findByRole("button", { name: /Retry/ }));

    expect(await screen.findByText("Claude Code")).toBeInTheDocument();
  });
});

describe("AgentConsentPage: confirming it's you", () => {
  const password = () => {
    vi.mocked(api.getLocalAuthStatus).mockResolvedValue({ enabled: true, awaiting_bootstrap: false, providers: [], email_delivery: false, password_reset: false });
    vi.mocked(api.authMe).mockResolvedValue({
      user: { id: "u1", email: "me@example.com", name: "Me" },
      email_verified: true,
      email_vouched: false,
      sign_in: { password: true, providers: {}, two_step: { on: false, backup_codes_left: 0 } },
    });
  };

  it("asks first, then approves with what was chosen", async () => {
    password();
    reverifyPassword.mockResolvedValue();
    approveAgentRequest.mockRejectedValueOnce(new api.ApiError("Confirm it's you to continue.", 403, "reauth_required", { code: "reauth_required" }));
    const user = userEvent.setup();
    render(<AgentConsentPage />);

    await user.click(await screen.findByRole("radio", { name: /Only call my workflow tools/ }));
    await user.click(approve());
    const confirm = await screen.findByRole("dialog", { name: "Confirm it's you" });
    await user.type(await within(confirm).findByLabelText("Password"), "pw{Enter}");

    await waitFor(() => expect(approveAgentRequest).toHaveBeenCalledTimes(2));
    expect(approveAgentRequest.mock.calls[1]).toEqual(["h1", ["workflow:invoke"], PERSONAL.id]);
    expect(await screen.findByRole("heading", { name: "Approved" })).toBeInTheDocument();
  });

  it("comes back from a round trip with the choice and workspace it left with, waiting for Approve", async () => {
    at(`/oauth/authorize?request=h1&approve-agent=1&choice=invoke&workspace=${ACME.id}`);
    render(<AgentConsentPage />);

    expect(await screen.findByRole("radio", { name: /Only call my workflow tools/ })).toBeChecked();
    expect(screen.getByRole("combobox", { name: "In which workspace?" })).toHaveValue(ACME.id);
    expect(screen.getByText("You confirmed it’s you. Press Approve to connect the agent.")).toBeInTheDocument();
    expect(approveAgentRequest).not.toHaveBeenCalled();
    expect(realLocation.search).toBe("?request=h1");
  });

  it("ignores a workspace it came back with that you no longer belong to", async () => {
    at("/oauth/authorize?request=h1&approve-agent=1&choice=build&workspace=org_gone");
    render(<AgentConsentPage />);

    expect(await screen.findByRole("combobox", { name: "In which workspace?" })).toHaveValue(PERSONAL.id);
  });
});

describe("AgentConsentPage: when there is nothing to answer", () => {
  it.each([
    ["client", "This agent can’t connect", /couldn’t confirm which agent this is/],
    ["redirect", "This agent can’t connect", /somewhere it never registered/],
    ["unavailable", "Agent sign-in is off", /connect to it with an API key/],
  ])("explains ?problem=%s without asking the service", async (problem, title, line) => {
    at(`/oauth/authorize?problem=${problem}`);
    render(<AgentConsentPage />);

    expect(await screen.findByRole("heading", { name: title })).toBeInTheDocument();
    expect(screen.getByText(line)).toBeInTheDocument();
    expect(readAgentRequest).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
  });

  it("says a link with no request is incomplete", async () => {
    at("/oauth/authorize");
    render(<AgentConsentPage />);

    expect(await screen.findByRole("heading", { name: "This link is incomplete" })).toBeInTheDocument();
    expect(readAgentRequest).not.toHaveBeenCalled();
  });
});
