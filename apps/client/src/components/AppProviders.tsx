"use client";

import { useEffect, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { guardHeldEnter } from "@/lib/heldEnter";
import { settleLeftoverAttempts } from "@/lib/issueApiKey";
import { keepToOneAccount } from "@/lib/ownPage";
import { DocumentTitle } from "./DocumentTitle";
import { ErrorBoundary } from "./ErrorBoundary";
import { ThemeProvider } from "./ThemeProvider";
import { Toaster } from "./ui/toast";

/** Client-side app shell mounted once in the root layout: theme, tab title, render-crash net, toast stack, the held-Enter guard from the first keystroke, the page kept to one account, and the API keys a closed page left to settle. */
export function AppProviders({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  useEffect(guardHeldEnter, []);
  useEffect(keepToOneAccount, []);
  useEffect(() => void settleLeftoverAttempts(), [pathname]);
  return (
    <ThemeProvider>
      <DocumentTitle />
      <ErrorBoundary>{children}</ErrorBoundary>
      <Toaster />
    </ThemeProvider>
  );
}
