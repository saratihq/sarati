"use client";

import type { ComponentProps } from "react";

/** One amber line left of the editor's Save about the steps; pressing it opens the first of them. */
export default function HeaderNote(props: Omit<ComponentProps<"button">, "type" | "className" | "style">) {
  return (
    <button
      type="button"
      className="h-8 min-w-0 flex-1 basis-[120px] sm:flex-none sm:max-w-[200px] xl:max-w-[360px] truncate p-0 border-none bg-transparent cursor-pointer text-[11px] text-left underline underline-offset-2"
      style={{ color: "var(--orchestr-warning)" }}
      {...props}
    />
  );
}
