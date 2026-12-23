/** Which step a name means where another step has it too, in the type the step's own panel shows its id in. */
export default function StepId({ id }: { id: string }) {
  return (
    <span className="min-w-0 truncate font-mono text-[10px] font-normal" style={{ color: "var(--orchestr-ink-subtle)" }} title={id}>
      {id}
    </span>
  );
}
