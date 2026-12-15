import { useEffect, useRef, useState, type ReactNode } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "zustand";
import { RetryLink } from "@/components/ui/retry-link";
import { useKeepFocus } from "@/lib/useKeepFocus";
import { useRetryHandBack } from "@/lib/useRetryHandBack";

const useLoaded = create<{ ready: boolean }>(() => ({ ready: false }));
const loadFromElsewhere = () => useLoaded.setState({ ready: true });
// Set from a timer, outside any input or store, as a fetch's answer is: React renders it as it would in the browser.
const later = { hide: () => {}, arrive: () => {} };
const failures: unknown[] = [];
const pressed = vi.fn();

beforeEach(() => {
  useLoaded.setState({ ready: false });
  failures.splice(0);
  pressed.mockClear();
});

const PLACES = { list: "list", "its button": "action", nothing: null } as const;

function Section({ ask, handTo = "list" }: { ask: () => Promise<boolean>; handTo?: keyof typeof PLACES }) {
  const ready = useLoaded((s) => s.ready);
  const list = useRef<HTMLDivElement>(null);
  const action = useRef<HTMLButtonElement>(null);
  const { retrying, run } = useRetryHandBack(ready, () => {
    const place = PLACES[handTo];
    return place && { list, action }[place].current;
  });
  const load = async () => useLoaded.setState({ ready: await ask() });
  return (
    <>
      {!ready && (
        <RetryLink retrying={retrying} onRetry={() => void run(load).catch((e: unknown) => failures.push(e))} className="" />
      )}
      <div ref={list} data-testid="list">
        <button ref={action} type="button" onClick={pressed}>
          Revoke
        </button>
      </div>
      <button type="button">Elsewhere</button>
    </>
  );
}

function Checker({ ask }: { ask: () => Promise<boolean> }) {
  const ready = useLoaded((s) => s.ready);
  const card = useRef<HTMLDivElement>(null);
  const { retrying, run } = useRetryHandBack(ready, () => card.current);
  const load = async () => useLoaded.setState({ ready: await ask() });
  return (
    <div ref={card} data-testid="card">
      <button type="button" aria-disabled={retrying || undefined} onClick={() => !retrying && void run(load)}>
        Check
      </button>
    </div>
  );
}

function AfterAwait() {
  const card = useRef<HTMLDivElement>(null);
  const { run } = useRetryHandBack(true, () => card.current);
  const later = async () => {
    await Promise.resolve();
    await run(() => Promise.resolve());
  };
  return (
    <div ref={card} data-testid="card">
      <button type="button" onClick={() => void later()}>
        Delete
      </button>
    </div>
  );
}

function Page({ children }: { children: ReactNode }) {
  const page = useRef<HTMLElement>(null);
  const [shown, setShown] = useState(true);
  useEffect(() => {
    later.hide = () => setShown(false);
  }, []);
  useKeepFocus(page);
  return (
    <main ref={page} aria-label="Page">
      {shown && children}
    </main>
  );
}

function Fetched({ ask }: { ask: () => Promise<boolean> }) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    later.arrive = () => setReady(true);
  }, []);
  const list = useRef<HTMLDivElement>(null);
  const { retrying, run } = useRetryHandBack(ready, () => list.current);
  return (
    <>
      {!ready && <RetryLink retrying={retrying} onRetry={() => void run(async () => setReady(await ask()))} className="" />}
      <div ref={list} data-testid="list">
        <button type="button">Revoke</button>
      </div>
    </>
  );
}

function asked() {
  const answers: PromiseWithResolvers<boolean>[] = [];
  const ask = () => {
    const answer = Promise.withResolvers<boolean>();
    answers.push(answer);
    return answer.promise;
  };
  return { ask, answer: (ready: boolean) => act(async () => answers.shift()!.resolve(ready)) };
}

const list = () => screen.getByTestId("list");
const revoke = () => screen.getByRole("button", { name: "Revoke" });

describe("useRetryHandBack", () => {
  it("keeps focus on Retry while it loads and when that fails, and hands it to its place once the page is ready, where Enter does nothing and Tab goes on in", async () => {
    const { ask, answer } = asked();
    const user = userEvent.setup();
    render(<Section ask={ask} />);

    screen.getByRole("button", { name: "Retry" }).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    await answer(false);
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();

    await user.keyboard("{Enter}");
    await answer(true);
    await user.keyboard("{Enter}{Enter} ");
    expect(pressed).not.toHaveBeenCalled();
    expect(list()).toHaveFocus();
    expect(list()).toHaveAttribute("tabindex", "-1");

    await user.tab();
    expect(revoke()).toHaveFocus();
    expect(list()).not.toHaveAttribute("tabindex");
    await user.click(list());
    expect(document.body).toHaveFocus();
  });

  it("hands focus to the section it ran in when its place has nothing to take it", async () => {
    const { ask, answer } = asked();
    const user = userEvent.setup();
    render(
      <section aria-label="Keys">
        <Section ask={ask} handTo="nothing" />
      </section>,
    );

    screen.getByRole("button", { name: "Retry" }).focus();
    await user.keyboard("{Enter}");
    await answer(true);
    expect(screen.getByRole("region", { name: "Keys" })).toHaveFocus();
    await user.tab();
    expect(revoke()).toHaveFocus();
    expect(screen.getByRole("region", { name: "Keys" })).not.toHaveAttribute("tabindex");
  });

  it("never hands focus to a control, so a repeated Enter can't press it", async () => {
    const { ask, answer } = asked();
    const user = userEvent.setup();
    render(<Section ask={ask} handTo="its button" />);

    screen.getByRole("button", { name: "Retry" }).focus();
    await user.keyboard("{Enter}");
    await answer(true);
    await user.keyboard("{Enter}");
    expect(pressed).not.toHaveBeenCalled();
    expect(document.body).toHaveFocus();
  });

  it("hands focus to its place when the control that ran the load still holds it, so another Enter can't run it again", async () => {
    const { ask, answer } = asked();
    const asks = vi.fn(ask);
    const user = userEvent.setup();
    render(<Checker ask={asks} />);
    const check = screen.getByRole("button", { name: "Check" });

    check.focus();
    await user.keyboard("{Enter}");
    await answer(false);
    expect(check).toHaveFocus();

    await user.keyboard("{Enter}");
    await answer(true);
    await user.keyboard("{Enter}");
    expect(asks).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("card")).toHaveFocus();
    expect(screen.getByTestId("card")).toHaveAttribute("tabindex", "-1");
  });

  it("hands focus back when a load run after an await settles before it ever shows as running, the page ready throughout", async () => {
    const user = userEvent.setup();
    render(<AfterAwait />);

    screen.getByRole("button", { name: "Delete" }).focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByTestId("card")).toHaveFocus());
  });

  it("leaves focus where you moved it while Retry loaded", async () => {
    const { ask, answer } = asked();
    const user = userEvent.setup();
    render(<Section ask={ask} />);

    await user.click(screen.getByRole("button", { name: "Retry" }));
    await user.click(screen.getByRole("button", { name: "Elsewhere" }));
    await answer(true);

    expect(screen.getByRole("button", { name: "Elsewhere" })).toHaveFocus();
  });

  it("leaves focus on the page when a Retry fails after you clicked away, never handing it to a place that isn't ready", async () => {
    const { ask, answer } = asked();
    const user = userEvent.setup();
    render(<Section ask={ask} />);

    await user.click(screen.getByRole("button", { name: "Retry" }));
    await user.click(document.body);
    await answer(false);

    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(document.body).toHaveFocus();
  });

  it("after a Retry that failed, leaves focus alone when the page gets ready from elsewhere", async () => {
    const { ask, answer } = asked();
    const user = userEvent.setup();
    render(<Section ask={ask} />);

    await user.click(screen.getByRole("button", { name: "Retry" }));
    await answer(false);
    screen.getByRole("button", { name: "Retry" }).blur();
    act(() => loadFromElsewhere());

    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(document.body).toHaveFocus();
  });

  it("never takes focus when the page gets ready without a Retry", () => {
    render(<Section ask={() => Promise.resolve(true)} />);

    act(() => loadFromElsewhere());

    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(document.body).toHaveFocus();
  });

  it("stops retrying when the load throws, handing the error to the caller, so Retry can be used again", async () => {
    const down = new Error("down");
    const user = userEvent.setup();
    render(<Section ask={() => Promise.reject(down)} />);

    screen.getByRole("button", { name: "Retry" }).focus();
    await user.keyboard("{Enter}");

    expect(await screen.findByRole("button", { name: "Retry" })).toHaveFocus();
    expect(failures).toEqual([down]);
  });

  it("leaves a Retry that failed, taken away from elsewhere while it holds focus, to what keeps the page's focus", async () => {
    const { ask, answer } = asked();
    const user = userEvent.setup();
    render(
      <Page>
        <Section ask={ask} />
      </Page>,
    );

    screen.getByRole("button", { name: "Retry" }).focus();
    await user.keyboard("{Enter}");
    await answer(false);
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();
    act(() => loadFromElsewhere());

    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("main", { name: "Page" })).toHaveFocus());
  });

  it("hands focus to its place, never to the page around it, when what Retry loads arrives from elsewhere while it runs", async () => {
    const answer = Promise.withResolvers<boolean>();
    const user = userEvent.setup();
    render(
      <Page>
        <Fetched ask={() => answer.promise} />
      </Page>,
    );

    screen.getByRole("button", { name: "Retry" }).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    setTimeout(later.arrive);
    await waitFor(() => expect(screen.queryByRole("button", { name: /Retry/ })).not.toBeInTheDocument());
    setTimeout(() => answer.resolve(true));

    await waitFor(() => expect(list()).toHaveFocus());
  });

  it("leaves a Retry still loading to what keeps the page's focus when it goes along with all it is in", async () => {
    const user = userEvent.setup();
    render(
      <Page>
        <Fetched ask={() => new Promise<boolean>(() => {})} />
      </Page>,
    );

    screen.getByRole("button", { name: "Retry" }).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    setTimeout(later.hide);

    await waitFor(() => expect(screen.queryByRole("button", { name: /Retry/ })).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("main", { name: "Page" })).toHaveFocus());
  });
});
