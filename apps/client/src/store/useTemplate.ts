"use client";

import { useCallback, useEffect, useState } from "react";
import { create } from "zustand";
import type { TemplateDetail } from "@/api/templates";
import { firstRunOf, notAskedFor, templateOf } from "@/lib/firstRun";
import type { MissingField } from "@/lib/workflow-validation";
import { sampleScopeOf, useWorkflow } from "@/store/useWorkflow";

/** The template the open canvas came from: undefined until that is known, null for none. `look` asks again where that failed. */
export function useTemplate(): { template: TemplateDetail | null | undefined; look: () => Promise<TemplateDetail | null> } {
  const slug = useWorkflow((s) => s.templateSlug);
  const [found, setFound] = useState<{ slug: string; template: TemplateDetail | null }>();
  useEffect(() => {
    if (!slug) return;
    let left = false;
    templateOf(slug)
      .then((template) => {
        if (!left) setFound({ slug, template });
      })
      .catch(() => undefined);
    return () => {
      left = true;
    };
  }, [slug]);
  const look = useCallback(async () => {
    if (!slug) return null;
    const template = await templateOf(slug);
    setFound({ slug, template });
    return template;
  }, [slug]);
  if (!slug) return { template: null, look };
  return { template: found?.slug === slug ? found.template : undefined, look };
}

const useRunPressed = create<Record<string, true>>(() => ({}));

/** Run was pressed in the workflow whose samples are kept under `scope`. */
export const noteRunPressed = (scope: string): void => useRunPressed.setState({ [scope]: true });

/** Whether the canvas holds a template's draft in which Run hasn't been pressed yet: Run is then the one thing to do, and nothing else asks for attention. */
export function useRunComesFirst(): boolean {
  const pressed = useRunPressed();
  return useWorkflow((s) => s.templateSlug !== null && s.workflowId === null && !pressed[sampleScopeOf(s)]);
}

/** Whether Run comes first and will ask for all of `missing` itself, so nobody else has to name them. */
export function useRunAsksFor(missing: MissingField[]): boolean {
  const first = useRunComesFirst();
  const { template } = useTemplate();
  const workflowJson = useWorkflow((s) => s.workflowJson);
  return first && (template === undefined || notAskedFor(missing, firstRunOf(template, workflowJson)).length === 0);
}
