import type { Metadata } from "next";
import { preload } from "react-dom";
import { AppProviders } from "@/components/AppProviders";
import "./globals.css";

// No `title` here: <DocumentTitle /> owns the tab title.
export const metadata: Metadata = {
  description: "Build-and-run automation platform with version control for your workflows.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  preload("/fonts/inter/v20/latin.woff2", { as: "font", type: "font/woff2" });
  return (
    // No theme class: ThemeProvider writes `.dark` onto <html> before first paint, hence suppressHydrationWarning.
    <html lang="en" suppressHydrationWarning>
      <body>
        <AppProviders>{children}</AppProviders>
      </body>
    </html>
  );
}
