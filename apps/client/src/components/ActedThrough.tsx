import type { MadeBy } from "@/api/client";
import { agentHost } from "@/lib/agentName";

/** The key or assistant that acted for the person named before it; nothing where they acted themselves, or nobody recorded it. */
export default function ActedThrough({ madeBy }: { madeBy?: MadeBy | null }) {
  if (!madeBy || madeBy.kind === "person") return null;
  const name = madeBy.name || agentHost(madeBy.client_id);
  return (
    <span className="wrap-anywhere" style={{ color: "var(--orchestr-ink-subtle)" }}>
      {" via "}
      <span
        className="text-[9px] py-[1px] px-1.5 rounded font-semibold uppercase"
        style={{ background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink-muted)" }}
      >
        {madeBy.kind === "agent" ? "Assistant" : "Key"}
      </span>
      {name && ` ${name}`}
    </span>
  );
}
