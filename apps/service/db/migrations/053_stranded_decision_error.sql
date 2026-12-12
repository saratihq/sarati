-- 053 — account deletion (constitution row 29): until v0.2.30 a run the reaper ended for a decision it could not take named its decider in its
-- error; each such error becomes the nameless one the reaper writes now (`STRANDED_DECISION_ERROR`). Idempotent: a re-run matches nothing.

UPDATE public.runtime_runs
   SET error = 'Decided, but the run could not resume to take the decision — run it again'
 WHERE status = 'error'
   AND error LIKE 'Decided by %, but the run could not resume to take the decision — run it again';
