import type {
  DesignCandidate,
  DesignDecision,
  Designer,
  DesignFallbackPolicy,
  DesignReview,
  StitchErrorKind
} from '../../shared/design';
import { getPool } from './pool';

export interface DesignRow {
  run_id: string;
  stitch_project: string | null;
  stitch_screen: string | null;
  stitch_candidate: DesignCandidate | null;
  codex_candidate: DesignCandidate | null;
  decision: DesignDecision | null;
  wait_reason: string | null;
  attempt_count: number;
  next_retry_at: Date | string | null;
  last_error_kind: StitchErrorKind | null;
  design_mode: DesignFallbackPolicy;
  stitch_account_id?: string | null;
  project_name?: string | null;
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export async function getDesign(runId: string): Promise<DesignRow | null> {
  const result = await getPool().query<DesignRow>(
    `SELECT rd.*, p.name AS project_name
     FROM run_designs rd
     JOIN runs r ON r.id = rd.run_id
     JOIN projects p ON p.id = r.project_id
     WHERE rd.run_id = $1`,
    [runId]
  );
  return result.rows[0] ?? null;
}

export async function getDesignReview(runId: string): Promise<DesignReview | null> {
  const row = await getDesign(runId);
  if (!row) return null;
  return {
    stitch: row.stitch_candidate?.screenshot ?? null,
    stitchMobile: row.stitch_candidate?.mobileScreenshot ?? null,
    codex: row.codex_candidate?.screenshot ?? null,
    codexMobile: row.codex_candidate?.mobileScreenshot ?? null,
    decision: row.decision,
    waitReason: row.wait_reason ?? null,
    attemptCount: Number(row.attempt_count ?? 0),
    nextRetryAt: toIso(row.next_retry_at),
    lastErrorKind: row.last_error_kind ?? null,
    designMode: (row.design_mode as DesignFallbackPolicy) ?? 'wait_for_both',
    stitchAccountId: row.stitch_account_id ?? null,
    projectName: row.project_name ?? null
  };
}

export async function beginDesign(
  runId: string,
  designMode: DesignFallbackPolicy = 'wait_for_both',
  stitchAccountId?: string | null
): Promise<void> {
  await getPool().query(
    `INSERT INTO run_designs (run_id, design_mode, stitch_account_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (run_id) DO UPDATE SET
       design_mode = EXCLUDED.design_mode,
       stitch_account_id = COALESCE(EXCLUDED.stitch_account_id, run_designs.stitch_account_id)`,
    [runId, designMode, stitchAccountId ?? null]
  );
}

export async function saveStitchResource(
  runId: string,
  field: 'project' | 'screen',
  id: string
): Promise<void> {
  const column = field === 'project' ? 'stitch_project' : 'stitch_screen';
  await getPool().query(`UPDATE run_designs SET ${column} = $2 WHERE run_id = $1`, [runId, id]);
}

export async function saveCandidate(
  runId: string,
  provider: Designer,
  candidate: DesignCandidate
): Promise<void> {
  const column = provider === 'stitch' ? 'stitch_candidate' : 'codex_candidate';
  await getPool().query(`UPDATE run_designs SET ${column} = $2::jsonb WHERE run_id = $1`, [
    runId,
    JSON.stringify(candidate)
  ]);
}

export async function saveDecision(runId: string, decision: DesignDecision): Promise<void> {
  await getPool().query(
    `UPDATE run_designs
     SET decision = $2::jsonb,
         wait_reason = NULL,
         next_retry_at = NULL,
         last_error_kind = NULL
     WHERE run_id = $1`,
    [runId, JSON.stringify(decision)]
  );
}

export async function saveDesignWaitState(
  runId: string,
  state: {
    waitReason: string;
    attemptCount: number;
    nextRetryAt: string | null;
    lastErrorKind: StitchErrorKind;
  }
): Promise<void> {
  await getPool().query(
    `UPDATE run_designs
     SET wait_reason = $2,
         attempt_count = $3,
         next_retry_at = $4,
         last_error_kind = $5
     WHERE run_id = $1`,
    [runId, state.waitReason, state.attemptCount, state.nextRetryAt, state.lastErrorKind]
  );
}

export async function clearDesignWaitState(runId: string): Promise<void> {
  await getPool().query(
    `UPDATE run_designs
     SET wait_reason = NULL,
         next_retry_at = NULL,
         last_error_kind = NULL
     WHERE run_id = $1`,
    [runId]
  );
}

export async function listWaitingDesignRuns(ownerMachine: string, accountId?: string | null): Promise<
  Array<{
    runId: string;
    lastErrorKind: StitchErrorKind | null;
    nextRetryAt: string | null;
    attemptCount: number;
    stitchAccountId: string | null;
  }>
> {
  const res = await getPool().query<{
    run_id: string;
    last_error_kind: StitchErrorKind | null;
    next_retry_at: Date | string | null;
    attempt_count: number;
    stitch_account_id: string | null;
  }>(
    `SELECT rd.run_id, rd.last_error_kind, rd.next_retry_at, rd.attempt_count, rd.stitch_account_id
     FROM run_designs rd
     JOIN runs r ON r.id = rd.run_id
     WHERE r.status = 'waiting'
       AND r.owner_machine = $1
       AND ($2::text IS NULL OR rd.stitch_account_id = $2)
     ORDER BY r.created_at ASC`,
    [ownerMachine, accountId ?? null]
  );
  return res.rows.map((r) => ({
    runId: r.run_id,
    lastErrorKind: r.last_error_kind,
    nextRetryAt: toIso(r.next_retry_at),
    attemptCount: Number(r.attempt_count ?? 0),
    stitchAccountId: r.stitch_account_id ?? null
  }));
}
