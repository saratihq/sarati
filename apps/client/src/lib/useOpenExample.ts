"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { openExample } from "@/api/templates";
import { toast } from "@/lib/toast";

/** Opens your example workflow, made the first time you ask; `opening` lasts until its editor is on screen. */
export function useOpenExample(): { open: () => void; opening: boolean } {
  const router = useRouter();
  const [opening, start] = useTransition();
  const open = () => {
    if (opening) return;
    start(async () => {
      try {
        const { workflow_id } = await openExample();
        start(() => router.push(`/workflows/${workflow_id}/edit`));
      } catch (e) {
        toast.error("Couldn't open the example", e instanceof Error ? e.message : undefined);
      }
    });
  };
  return { open, opening };
}
