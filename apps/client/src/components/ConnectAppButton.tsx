"use client";

import { useEffect, useRef, useState, type ComponentProps } from "react";
import { Button } from "@/components/ui/button";
import ConnectKeyDialog from "@/components/ConnectKeyDialog";
import { catalogEntries } from "@/components/NodeCatalogPanel";
import { keyAppIn, type ByoApp } from "@/lib/byoConnect";
import { connectAppWithFeedback } from "@/lib/managedConnect";
import { reloadStepAccounts } from "@/store/useStepAccounts";

/** `slug` as an app that connects with a key here; null for one with a one-click sign-in, and where that can't be learned. */
async function keyAppOf(slug: string): Promise<ByoApp | null> {
  const catalog = await catalogEntries();
  return catalog && keyAppIn(catalog, slug).catch(() => null);
}

/** THE Connect-an-app button — every surface renders this one, and every connect asks again what the open canvas's steps run as. It signs in to the app in a popup, or opens the form for a key where the app takes one and has no one-click sign-in. */
export default function ConnectAppButton({
  app,
  appName,
  onConnected,
  children,
  ...buttonProps
}: {
  /** App slug the service links (e.g. "slack", "google-sheets"). */
  app: string;
  /** Display name for copy ("Connect Slack", "Connected Slack"). */
  appName: string;
  /** Fires on success with the new connection id (refresh lists, attach to steps…). */
  onConnected?: (connectionId: string) => void;
} & Omit<ComponentProps<typeof Button>, "onClick" | "children"> & { children?: React.ReactNode }) {
  const [connecting, setConnecting] = useState(false);
  const [looking, setLooking] = useState(false);
  // The app whose key is being entered.
  const [entering, setEntering] = useState<ByoApp | null>(null);
  // Undefined until known, which `asked` waits for.
  const [keyApp, setKeyApp] = useState<ByoApp | null>();
  const asked = useRef<Promise<ByoApp | null>>(undefined);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Known before the press: a popup has to open in the press itself.
  useEffect(() => {
    let left = false;
    asked.current = keyAppOf(app);
    void asked.current.then((found) => {
      if (!left) setKeyApp(found);
    });
    return () => {
      left = true;
    };
  }, [app]);

  const connect = async () => {
    if (connecting || looking) return;
    let key = keyApp;
    if (key === undefined) {
      setLooking(true);
      key = await asked.current;
      if (!mounted.current) return;
      setLooking(false);
    }
    if (key) return setEntering(key);
    setConnecting(true);
    const connectionId = await connectAppWithFeedback(app, appName);
    // The popup can outlive the surface that opened it, so only touch state while mounted.
    if (mounted.current) setConnecting(false);
    if (!connectionId) return;
    void reloadStepAccounts();
    onConnected?.(connectionId);
  };

  return (
    <>
      <Button {...buttonProps} onClick={() => void connect()} pending={connecting || looking}>
        {connecting ? "Waiting for sign-in…" : (children ?? `Connect ${appName}`)}
      </Button>
      {entering && <ConnectKeyDialog app={entering} onClose={() => setEntering(null)} onConnected={onConnected} />}
    </>
  );
}
