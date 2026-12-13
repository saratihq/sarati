import SettingsShell from "@/components/SettingsShell";

// Every Settings page shares one shell; auth is enforced by src/middleware.ts.
export default function SettingsLayout({ children }: { children: React.ReactNode }) {
  return <SettingsShell>{children}</SettingsShell>;
}
