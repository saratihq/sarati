"use client";

import { useEffect } from "react";
import { useNodeIcons } from "@/store/useNodeIcons";
import { appDisplayName } from "@/lib/connections";
import { useUnconnectedApps } from "@/store/useStepAccounts";
import { useRunComesFirst } from "@/store/useTemplate";
import ConnectAppButton from "./ConnectAppButton";
import NodeIcon from "./NodeIcon";

/** A Connect chip per app a step has no account for; never writes to the canvas, never blocks Create/Deploy. */
export default function ConnectCaptureBanner() {
  const { apps: unconnected } = useUnconnectedApps();
  const runComesFirst = useRunComesFirst();

  useEffect(() => {
    if (unconnected.length > 0) {
      void useNodeIcons.getState().fetchIcons(unconnected.map((app) => `${app}.connection`));
    }
  }, [unconnected]);

  if (unconnected.length === 0 || runComesFirst) return null;

  return (
    <div
      role="status"
      data-testid="connect-capture-banner"
      className="flex items-center flex-wrap gap-x-3 gap-y-2 rounded-xl px-3.5 py-2.5 mt-3"
      style={{ background: "var(--orchestr-accent-tint)", border: "1px solid var(--orchestr-line)" }}
    >
      <span className="text-[12px]" style={{ color: "var(--orchestr-ink-muted)" }}>
        <span className="font-semibold" style={{ color: "var(--orchestr-ink)" }}>
          {unconnected.length === 1 ? "1 app needs connecting" : `${unconnected.length} apps need connecting`}
        </span>{" "}
        — those steps will run as the account you connect.
      </span>
      {unconnected.map((app) => (
        <ConnectAppButton
          key={app}
          app={app}
          appName={appDisplayName(app)}
          size="xs"
          variant="secondary"
          data-testid={`connect-app-${app}`}
        >
          <NodeIcon nodeType={`${app}.connection`} size={12} />
          Connect {appDisplayName(app)}
        </ConnectAppButton>
      ))}
    </div>
  );
}
