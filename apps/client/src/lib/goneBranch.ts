import * as api from "@/api/client";
import { toast } from "@/lib/toast";

/** Said by a page whose address names a branch the workflow no longer has, as it opens another in its place. */
export function sayBranchGone(branch: string, opened = "main"): void {
  toast.info(`“${branch}” is gone; this is ${opened}`);
}

/** Which of `names` the workflow no longer has, asked once a load of them `failed`; none when that failed for another reason, or when nobody can tell. */
export async function goneBranches(failed: unknown, workflowId: string, names: string[]): Promise<string[]> {
  if (!api.isGone(failed)) return [];
  const listed = await api.listBranches(workflowId).catch(() => null);
  return listed ? names.filter((name) => !listed.branches.some((b) => b.name === name)) : [];
}
