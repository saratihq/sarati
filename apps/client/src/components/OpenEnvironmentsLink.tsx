import Link from "next/link";
import { ENVIRONMENTS_PAGE } from "@/lib/settingsRoutes";

/** Leads whoever can't replace a key themselves to whose it is, and to assigning another account. */
export default function OpenEnvironmentsLink({ className = "" }: { className?: string }) {
  return (
    <Link
      href={ENVIRONMENTS_PAGE}
      className={`underline underline-offset-2 ${className}`}
      style={{ color: "var(--orchestr-ink)" }}
    >
      Open Environments
    </Link>
  );
}
