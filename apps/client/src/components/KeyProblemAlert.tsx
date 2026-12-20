import { CircleAlert } from "lucide-react";
import type { KeyProblem } from "@/lib/useKeyAttempt";
import { cn } from "@/lib/utils";

function copyOf(problem: KeyProblem): string {
  switch (problem.kind) {
    case "dropped":
      return problem.message
        ? `${problem.message} The key didn’t reach you — try again, and if a key was made anyway, it’s revoked first.`
        : "The connection dropped, so the key didn’t reach you. Check your connection and try again — if a key was made anyway, it’s revoked first.";
    case "in_progress":
      return "Sarati is still making the key. Try again in a moment.";
    case "lost":
      return `A key named “${problem.name}” was made but never reached you, and another key has the same name, so neither was revoked. Revoke the one you don’t use in Settings › Keys.`;
    default:
      return problem.message;
  }
}

/** Why the last try made no key the screen can show, as an alert. */
export function KeyProblemAlert({ problem, className }: { problem: KeyProblem; className?: string }) {
  return (
    <div
      role="alert"
      className={cn("flex items-start gap-2 py-2 px-3 rounded-lg text-xs leading-4", className)}
      style={{ background: "var(--orchestr-danger-tint)", color: "var(--orchestr-ink)" }}
    >
      <CircleAlert size={13} aria-hidden className="shrink-0 mt-[1.5px]" style={{ color: "var(--orchestr-danger)" }} />
      <span>{copyOf(problem)}</span>
    </div>
  );
}
