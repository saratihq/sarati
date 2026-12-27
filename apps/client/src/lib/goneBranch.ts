import { toast } from "@/lib/toast";

/** Said by a page whose address names a branch the workflow no longer has, as it opens main in its place. */
export function sayBranchGone(branch: string): void {
  toast.info(`There is no branch “${branch}” now; this is main`);
}
