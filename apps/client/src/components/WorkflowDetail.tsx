"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams, usePathname, useRouter } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import * as api from "@/api/client";
import { Button } from "@/components/ui/button";
import InlineRename from "@/components/InlineRename";
import { RetryRegion } from "@/components/ui/retry-region";
import { toast } from "@/lib/toast";

// What the nested overview/settings pages read: workflow id + name, plus the setter.
export interface WorkflowOutletContext {
  workflowId: string;
  workflowName: string;
  setWorkflowName: (name: string) => void;
}

const WorkflowContext = createContext<WorkflowOutletContext | null>(null);

/** The enclosing WorkflowDetail's context — throws when used outside it. */
export function useWorkflowContext(): WorkflowOutletContext {
  const ctx = useContext(WorkflowContext);
  if (!ctx) {
    throw new Error("useWorkflowContext must be used within WorkflowDetail");
  }
  return ctx;
}

// A slim header row (back link + workflow name) above the routed page.
export default function WorkflowDetail({ children }: { children: React.ReactNode }) {
  const params = useParams();
  const id = params?.id ? String(params.id) : undefined;
  const router = useRouter();
  // Back always means one level up: sub-pages → the workflow, overview → the dashboard.
  const pathname = usePathname();
  const subPage = pathname?.endsWith("/runs") ? "Runs" : pathname?.endsWith("/settings") ? "Settings" : null;
  const [workflowName, setWorkflowName] = useState("...");
  const [error, setError] = useState<string | null>(null);
  const [lastId, setLastId] = useState(id);

  if (id !== lastId) {
    setLastId(id);
    setWorkflowName("...");
    setError(null);
  }

  // The request whose answer still counts; none once the person has left.
  const asked = useRef<object | null>(null);
  const load = useCallback(async () => {
    if (!id) return;
    const request = {};
    asked.current = request;
    try {
      const wf = await api.getWorkflow(id);
      if (asked.current !== request) return;
      setWorkflowName(wf.name);
      setError(null);
    } catch (e) {
      if (asked.current !== request) return;
      if (!api.isWorkflowGone(e, id)) {
        setError(e instanceof Error ? e.message : "Couldn't open this workflow.");
        return;
      }
      // Say why before bouncing — a silent dump to the dashboard reads as a broken app.
      toast.error("Workflow not found", "It may have been deleted, or you don't have access.");
      router.push("/");
    }
  }, [id, router]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load() sets state only once it answers
    void load();
    return () => {
      asked.current = null;
    };
  }, [load]);
  const shownName = error === null ? workflowName : "Workflow";

  return (
    <div className="py-6 px-8">
      <div className="max-w-[1100px] mx-auto">
        <div className="flex items-center gap-2 mb-5 min-w-0">
          <Button variant="ghost" size="sm" asChild>
            <Link href={subPage ? `/workflows/${id}/overview` : "/"}>
              <ArrowLeft size={13} />
              {subPage ? shownName : "All workflows"}
            </Link>
          </Button>
          <span className="text-[13px]" style={{ color: "var(--orchestr-ink-faint)" }}>
            /
          </span>
          {subPage ? (
            <h1 className="text-[15px] font-semibold m-0 truncate" style={{ color: "var(--orchestr-ink)" }}>
              {subPage}
            </h1>
          ) : (
            <InlineRename
              workflowId={id}
              name={shownName}
              canRename={error === null && workflowName !== "..."}
              onRenamed={setWorkflowName}
              textClassName="text-[15px] font-semibold m-0 truncate"
            />
          )}
        </div>
        <WorkflowContext.Provider value={{ workflowId: id ?? "", workflowName, setWorkflowName }}>
          <RetryRegion error={error} onRetry={load}>
            {children}
          </RetryRegion>
        </WorkflowContext.Provider>
      </div>
    </div>
  );
}
