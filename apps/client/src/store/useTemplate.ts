"use client";

import { useCallback, useEffect, useState } from "react";
import type { TemplateDetail } from "@/api/templates";
import { templateOf } from "@/lib/firstRun";
import { useWorkflow } from "@/store/useWorkflow";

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
