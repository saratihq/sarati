import { DomainError } from '../common/domain-error';
import type { IRNode } from '../ir/models';
import { referencesIn } from '../runtime/reference-scan';
import { isCodeNode, isTriggerNode } from './compile-ir';

// A `{{$vars…}}`, by what follows the first `{{`: a third brace or another `{{` may come before it. `$varsity` is another name.
const VARS_REF = /(?:^\{?|\{\{)\s*(\$vars(?![\w$-])(?:\.[\w-]{1,50})?)/;

/** Refuses a step that holds `{{$vars…}}`: a newer release fills it, and this one would send it as text. Triggers and Code steps fill no reference. */
export function assertNoVarsRef(node: IRNode): void {
  if (isTriggerNode(node) || isCodeNode(node)) return;
  for (const { content } of referencesIn(node.parameters)) {
    const found = VARS_REF.exec(content.trim())?.[1];
    if (found === undefined) continue;
    throw new DomainError(
      `"${node.name}" uses {{${found}}}, which needs a newer Sarati. Update Sarati, or write the value into the step itself.`,
      400,
      { code: 'needs_newer_version', node_id: node.id },
    );
  }
}
