import { Fragment, StrictMode, useEffect, useRef, useState, type ReactNode } from "react";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { RetryRegion } from "@/components/ui/retry-region";
import { alertsAdded } from "@/lib/alertsAdded.testing";
import { useKeepFocus } from "@/lib/useKeepFocus";

const FAILED = "Couldn't load the API keys";

function Keys({ load, arrives }: { load: () => Promise<void>; arrives?: Promise<void> }) {
  const [error, setError] = useState<string | null>(FAILED);
  const reload = async () => {
    try {
      await load();
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : FAILED);
    }
  };
  useEffect(() => {
    void arrives?.then(() => setError(null));
  }, [arrives]);
  return (
    <section aria-label="API keys">
      <RetryRegion error={error} onRetry={reload}>
        <p>Nightly export</p>
      </RetryRegion>
    </section>
  );
}

function Page({ children }: { children: ReactNode }) {
  const page = useRef<HTMLElement>(null);
  useKeepFocus(page);
  return (
    <main ref={page} aria-label="Page">
      {children}
    </main>
  );
}

function ClosesOnEscape({ load }: { load: () => Promise<void> }) {
  const [open, setOpen] = useState(true);
  useEffect(() => {
    const close = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, []);
  return open ? <Keys load={load} /> : null;
}

describe("RetryRegion", () => {
  it("puts up a new alert when a Retry fails again, the same failure too, quiet while it retries, with focus kept on Retry", async () => {
    const loading = Promise.withResolvers<void>();
    const user = userEvent.setup();
    render(<Keys load={() => loading.promise} />);
    act(() => screen.getByRole("button", { name: "Retry" }).focus());
    const added = alertsAdded();

    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    expect(screen.getByText(FAILED)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    await act(async () => loading.reject(new Error(FAILED)));
    expect(added).toEqual([FAILED]);
    expect(screen.getByRole("alert")).toHaveTextContent(FAILED);
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();
  });

  it.each([
    ["", Fragment],
    [", under StrictMode as in development", StrictMode],
  ])("hands focus to what loaded when it arrives some other way while Retry holds focus%s", async (_, Mode) => {
    const arrival = Promise.withResolvers<void>();
    render(
      <Mode>
        <Keys load={() => Promise.reject(new Error(FAILED))} arrives={arrival.promise} />
      </Mode>,
    );
    act(() => screen.getByRole("button", { name: "Retry" }).focus());

    await act(async () => arrival.resolve());
    expect(document.activeElement).toContainElement(screen.getByText("Nightly export"));
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
  });

  it("hands focus to what loaded, not to the page around it, when it arrives some other way while Retry holds focus", async () => {
    const arrival = Promise.withResolvers<void>();
    render(
      <Page>
        <Keys load={() => Promise.reject(new Error(FAILED))} arrives={arrival.promise} />
      </Page>,
    );
    act(() => screen.getByRole("button", { name: "Retry" }).focus());

    await act(async () => arrival.resolve());
    await new Promise((settle) => setTimeout(settle, 50));
    expect(document.activeElement).toContainElement(screen.getByText("Nightly export"));
    expect(screen.getByRole("main", { name: "Page" })).not.toHaveFocus();
  });

  it.each([
    ["on another control", () => screen.getByRole("button", { name: "Elsewhere" })],
    ["on nothing", () => document.body],
  ])("leaves focus %s where it is when what it shows arrives some other way", async (_case, holder) => {
    const arrival = Promise.withResolvers<void>();
    render(
      <>
        <button>Elsewhere</button>
        <Keys load={() => Promise.reject(new Error(FAILED))} arrives={arrival.promise} />
      </>,
    );
    act(() => holder().focus());

    await act(async () => arrival.resolve());
    expect(screen.getByText("Nightly export")).toBeInTheDocument();
    expect(document.activeElement).toBe(holder());
  });

  const modes = [
    ["", Fragment],
    [", under StrictMode as in development", StrictMode],
  ] as const;
  const gone = [
    ["holds focus", false, () => Promise.reject(new Error(FAILED)), "Retry"],
    ["holds focus, having failed again", true, () => Promise.reject(new Error(FAILED)), "Retry"],
    ["runs", true, () => new Promise<void>(() => {}), "Retrying…"],
  ] as const;
  it.each(modes.flatMap(([mode, Mode]) => gone.map(([held, ran, load, name]) => [held, mode, Mode, ran, load, name] as const)))(
    "leaves focus to the page, never its body, when it goes along with all it is in while Retry %s%s",
    async (_held, _mode, Mode, ran, load, name) => {
      const user = userEvent.setup();
      render(
        <Mode>
          <Page>
            <ClosesOnEscape load={load} />
          </Page>
        </Mode>,
      );
      act(() => screen.getByRole("button", { name: "Retry" }).focus());
      if (ran) await user.keyboard("{Enter}");
      expect(screen.getByRole("button", { name })).toHaveFocus();

      await user.keyboard("{Escape}");
      expect(screen.queryByRole("button", { name: /Retry/ })).not.toBeInTheDocument();
      await vi.waitFor(() => expect(screen.getByRole("main", { name: "Page" })).toHaveFocus());
    },
  );
});
