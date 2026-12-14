import SettingsShell from "@/components/SettingsShell";

// Every Settings page shares one shell; src/proxy.ts sends a signed-out visitor to sign in.
export default function SettingsLayout({ children }: { children: React.ReactNode }) {
  return <SettingsShell>{children}</SettingsShell>;
}
