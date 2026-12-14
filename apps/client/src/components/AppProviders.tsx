"use client";

import { useEffect, type ReactNode } from "react";
import { guardHeldEnter } from "@/lib/heldEnter";
import { DocumentTitle } from "./DocumentTitle";
import { ErrorBoundary } from "./ErrorBoundary";
import { ThemeProvider } from "./ThemeProvider";
import { Toaster } from "./ui/toast";

/** Client-side app shell mounted once in the root layout: theme, tab title, render-crash net, toast stack, and the held-Enter guard from the first keystroke. */
export function AppProviders({ children }: { children: ReactNode }) {
  useEffect(guardHeldEnter, []);
  return (
    <ThemeProvider>
      <DocumentTitle />
      <ErrorBoundary>{children}</ErrorBoundary>
      <Toaster />
    </ThemeProvider>
  );
}
