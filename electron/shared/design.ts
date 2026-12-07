export type Designer = 'stitch' | 'codex';
export const designChoiceWindowMs = 60_000;

export type StitchErrorKind =
  | 'rate_limit'
  | 'quota_exhausted'
  | 'network'
  | 'invalid_key'
  | 'permission_denied'
  | 'unknown';

export type DesignFallbackPolicy = 'wait_for_both' | 'continue_with_openai';

export interface DesignCandidate {
  html: string;
  screenshot: string;
  mobileScreenshot?: string | null;
}

export const designCriteria = ['requirements', 'usability', 'accessibility', 'visualHierarchy'] as const;
export type DesignScores = Record<(typeof designCriteria)[number], number>;

export interface DesignDecision {
  winner: Designer;
  selectedBy?: 'user' | 'antigravity';
  mode?: 'comparison' | 'single_design';
  note?: string;
  scores: Partial<Record<Designer, DesignScores>>;
  reasons: Partial<Record<Designer, string>>;
}

export interface DesignReview {
  choiceDeadline: string | null;
  stitch: string | null;
  stitchMobile?: string | null;
  codex: string | null;
  codexMobile?: string | null;
  decision: DesignDecision | null;
  waitReason: string | null;
  attemptCount: number;
  nextRetryAt: string | null;
  lastErrorKind: StitchErrorKind | null;
  designMode: DesignFallbackPolicy;
  stitchAccountId?: string | null;
  projectName?: string | null;
}

export function designScore(scores: DesignScores): number {
  return scores.requirements * 4 + scores.usability * 3 + scores.accessibility * 2 + scores.visualHierarchy;
}
