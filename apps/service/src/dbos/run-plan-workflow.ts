/** The legacy engine's DBOS workflow name; a persisted identifier in `dbos.workflow_status` of every run it has in flight. */
export const RUN_PLAN_WORKFLOW = 'orchestr.runPlan';

/** The sequenced engine's DBOS workflow name, which a run that takes nothing over starts on; a persisted identifier too. */
export const RUN_PLAN_V2_WORKFLOW = 'orchestr.runPlan.v2';

/** The same engine's name for a run that takes over what an earlier one did, which a release before v0.2.45 would do again; a persisted identifier too. */
export const RUN_PLAN_V3_WORKFLOW = 'orchestr.runPlan.v3';

/** The names the sequenced engine runs under. */
export const SEQUENCED_WORKFLOWS: ReadonlySet<string> = new Set([RUN_PLAN_V2_WORKFLOW, RUN_PLAN_V3_WORKFLOW]);

/** Every engine's workflow names: a run in flight under one of them is one this service resumes. */
export const RUN_PLAN_WORKFLOWS: ReadonlySet<string> = new Set([RUN_PLAN_WORKFLOW, ...SEQUENCED_WORKFLOWS]);
