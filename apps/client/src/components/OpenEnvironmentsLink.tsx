import Link from "next/link";

/** Leads whoever can't replace a key themselves to whose it is, and to assigning another account. */
export default function OpenEnvironmentsLink({ className = "" }: { className?: string }) {
  return (
    <Link
      href="/integrations?picker=0"
      className={`underline underline-offset-2 ${className}`}
      style={{ color: "var(--orchestr-ink)" }}
    >
      Open Environments
    </Link>
  );
}
