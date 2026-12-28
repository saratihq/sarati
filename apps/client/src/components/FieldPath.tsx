/** Where a changed field is saved, beside its name. */
export default function FieldPath({ path }: { path: string }) {
  return (
    <>
      {" "}
      <span className="font-mono text-[10px] break-all" style={{ color: "var(--orchestr-ink-subtle)" }}>
        {path}
      </span>
    </>
  );
}
