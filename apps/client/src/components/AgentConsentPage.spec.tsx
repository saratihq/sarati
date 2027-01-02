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
const reverifyPassword = vi.mocked(api.reverifyPassword);

const REQUEST: api.AgentRequest = {
  client_id: "8b1f2d0e-0000-4000-8000-000000000001",
  client_name: "Claude Code",
  redirect_host: "127.0.0.1",
  expires_at: "2026-12-22T12:30:00.000Z",
  workspaces: [],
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

    expect(await screen.findByRole("heading", { name: "Let an assistant use Sarati?" })).toBeInTheDocument();
    expect(screen.getByText("Claude Code")).toBeInTheDocument();
    expect(screen.getByText("Name not verified")).toBeInTheDocument();
    expect(screen.getByText("Returns you to this computer (127.0.0.1)")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /Build with your assistant/ })).toBeChecked();
    expect(screen.getByRole("radio", { name: /Only call my workflow tools/ })).not.toBeChecked();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(screen.getByText("It acts as you in your personal workspace until you revoke it in Settings › Keys.")).toBeInTheDocument();
    expect(approve()).toHaveAttribute("data-variant", "ai");
    expect(readAgentRequest).toHaveBeenCalledWith("h1");
  });

  it("approves with the choice's own scopes, then sends the browser back to the agent", async () => {
    const user = userEvent.setup();
    render(<AgentConsentPage />);

    await user.click(await screen.findByRole("radio", { name: /Only call my workflow tools/ }));
    await user.click(approve());

    expect(approveAgentRequest).toHaveBeenCalledWith("h1", ["workflow:invoke"]);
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
    approveAgentRequest.mockRejectedValueOnce(
      new api.ApiError("This account has no personal workspace, so no assistant can be connected to it.", 409, "no_personal_workspace", {
        code: "no_personal_workspace",
      }),
    );
    render(<AgentConsentPage />);

    await user.click(await screen.findByRole("button", { name: "Approve" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("This account has no personal workspace");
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

const ACME: api.AgentWorkspace = { id: "org-a", name: "Acme Studio", agents_paused: false };
const QUIET: api.AgentWorkspace = { id: "org-q", name: "Quiet Co", agents_paused: true };
const where = () => screen.findByRole("combobox", { name: "Where may it work?" });
const tick = (name: string) => screen.getByRole("checkbox", { name });
const offering = (...workspaces: api.AgentWorkspace[]) => readAgentRequest.mockResolvedValue({ ...REQUEST, workspaces });

describe("AgentConsentPage: in a shared workspace", () => {
  it("asks where it may work, your personal workspace first and chosen, with today's choices and approval there", async () => {
    offering(ACME, QUIET);
    const user = userEvent.setup();
    render(<AgentConsentPage />);

    expect(await where()).toHaveDisplayValue("Personal");
    expect(within(await where()).getAllByRole("option").map((o) => o.textContent)).toEqual(["Personal", "Acme Studio", "Quiet Co"]);
    expect(screen.getByRole("radiogroup", { name: "What may it do?" })).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.getByText("It acts as you in your personal workspace until you revoke it in Settings › Keys.")).toBeInTheDocument();
    await user.click(approve());
    expect(approveAgentRequest).toHaveBeenCalledWith("h1", ["workflow:read", "workflow:write", "run:dry"]);
  });

  it("offers three ticks there, only the first on, says who sees and can revoke it, and approves with the first's names in that workspace", async () => {
    offering(ACME);
    const user = userEvent.setup();
    render(<AgentConsentPage />);

    await user.selectOptions(await where(), "Acme Studio");
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    const group = screen.getByRole("group", { name: "What may it do there?" });
    expect(within(group).getAllByRole("checkbox").map((box) => [box.getAttribute("value"), (box as HTMLInputElement).checked])).toEqual([
      ["propose", true],
      ["accounts", false],
      ["run", false],
    ]);
    expect(tick("Use my accounts in dry runs")).toHaveAccessibleDescription(/your mail included/);
    expect(screen.getByText("Everyone in Acme Studio sees its name and that it’s yours. You, an owner or an admin can revoke it.")).toBeInTheDocument();
    await user.click(approve());

    expect(approveAgentRequest).toHaveBeenCalledWith("h1", ["workflow:propose", "workflow:view", "run:preview"], "org-a");
    expect(navigatedTo).toEqual([BACK]);
  });

  it("approves with each thing ticked, takes accounts away with proposing, and can't approve nothing", async () => {
    offering(ACME);
    const user = userEvent.setup();
    render(<AgentConsentPage />);
    await user.selectOptions(await where(), "Acme Studio");

    await user.click(tick("Use my accounts in dry runs"));
    await user.click(tick("Propose changes"));
    expect(tick("Use my accounts in dry runs")).not.toBeChecked();
    expect(tick("Use my accounts in dry runs")).toBeDisabled();
    expect(approve()).toBeDisabled();
    expect(screen.getByText("Tick at least one.")).toBeInTheDocument();

    await user.click(tick("Propose changes"));
    expect(screen.queryByText("Tick at least one.")).not.toBeInTheDocument();
    expect(tick("Use my accounts in dry runs")).not.toBeChecked();
    await user.click(tick("Use my accounts in dry runs"));
    await user.click(tick("Run published workflows"));
    await user.click(approve());
    expect(approveAgentRequest).toHaveBeenCalledWith(
      "h1",
      ["workflow:propose", "workflow:view", "run:preview", "connection:use", "connection:list", "workflow:call"],
      "org-a",
    );
  });

  it("lets none into a workspace whose agents are turned off, saying so, and still into another", async () => {
    offering(ACME, QUIET);
    const user = userEvent.setup();
    render(<AgentConsentPage />);

    await user.selectOptions(await where(), "Quiet Co");
    expect(screen.getByRole("status")).toHaveTextContent("An owner or admin of Quiet Co has turned assistants off there, so none can be let in.");
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.queryByText(/sees its name/)).not.toBeInTheDocument();
    expect(approve()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
    await user.selectOptions(await where(), "Acme Studio");
    expect(approve()).toBeEnabled();
  });

  it("shows the refusal of a workspace whose agents were turned off meanwhile, gone once another is chosen", async () => {
    offering(ACME);
    const refusal = "An owner or admin of Acme Studio has turned assistants off there, so none can be let in.";
    approveAgentRequest.mockRejectedValueOnce(new api.ApiError(refusal, 403, "agents_paused", { code: "agents_paused" }));
    const user = userEvent.setup();
    render(<AgentConsentPage />);

    await user.selectOptions(await where(), "Acme Studio");
    await user.click(approve());
    expect(await screen.findByRole("alert")).toHaveTextContent(refusal);
    await user.selectOptions(await where(), "Personal");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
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
    expect(approveAgentRequest.mock.calls[1]).toEqual(["h1", ["workflow:invoke"]]);
    expect(await screen.findByRole("heading", { name: "Approved" })).toBeInTheDocument();
  });

  it("comes back from a round trip with the choice it left with, waiting for Approve", async () => {
    at("/oauth/authorize?request=h1&approve-agent=1&choice=invoke");
    render(<AgentConsentPage />);

    expect(await screen.findByRole("radio", { name: /Only call my workflow tools/ })).toBeChecked();
    expect(screen.getByText("You confirmed it’s you. Press Approve to connect the assistant.")).toBeInTheDocument();
    expect(approveAgentRequest).not.toHaveBeenCalled();
    expect(realLocation.search).toBe("?request=h1");
  });
});

describe("AgentConsentPage: back from confirming it's you, in a shared workspace", () => {
  it("has the workspace and the ticks it left with, waiting for Approve", async () => {
    offering(ACME);
    at("/oauth/authorize?request=h1&approve-agent=1&workspace=org-a&may=propose+run");
    const user = userEvent.setup();
    render(<AgentConsentPage />);

    expect(await where()).toHaveDisplayValue("Acme Studio");
    expect([tick("Propose changes"), tick("Use my accounts in dry runs"), tick("Run published workflows")].map((box) => (box as HTMLInputElement).checked)).toEqual([true, false, true]);
    expect(approveAgentRequest).not.toHaveBeenCalled();
    expect(realLocation.search).toBe("?request=h1");
    await user.click(approve());
    expect(approveAgentRequest).toHaveBeenCalledWith("h1", ["workflow:propose", "workflow:view", "run:preview", "workflow:call"], "org-a");
  });

  it("falls back to your personal workspace when the one it left with is no longer offered", async () => {
    offering(QUIET);
    at("/oauth/authorize?request=h1&approve-agent=1&workspace=org-a&may=nonsense");
    render(<AgentConsentPage />);

    expect(await where()).toHaveDisplayValue("Personal");
    expect(screen.getByRole("radio", { name: /Build with your assistant/ })).toBeChecked();
  });
});

describe("AgentConsentPage: when there is nothing to answer", () => {
  it.each([
    ["client", "This assistant can’t connect", /couldn’t confirm which assistant this is/],
    ["redirect", "This assistant can’t connect", /somewhere it never registered/],
    ["request", "This assistant can’t connect", /a sign-in request Sarati can’t accept/],
    ["unavailable", "Assistant sign-in is off", /connect to it with an API key/],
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
