/**
 * Zero-dependency hook allowing `eligibility.ts` to remain 100% Cloudflare Workers safe
 * (no transitive `better-sqlite3` import) while Node.js (`history.ts`) registers synchronous
 * SQLite persistence on load.
 */
export interface DecisionRecorderParams {
  offer_ids: string[];
  horizon_days: number;
  opportunity_cost_apy_pct: number;
  now?: Date;
}

export interface RecordedDecisionSummary {
  decision_id: string;
  terms_cursor: number;
}

type RecorderFn = (params: DecisionRecorderParams) => RecordedDecisionSummary;

let _recorder: RecorderFn | null = null;

export function registerDecisionRecorder(fn: RecorderFn): void {
  _recorder = fn;
}

export function recordDecisionHook(params: DecisionRecorderParams): RecordedDecisionSummary {
  if (_recorder) return _recorder(params);
  const ts = (params.now ?? new Date()).getTime().toString(36);
  const rand = Math.random().toString(16).slice(2, 10);
  return { decision_id: `dec_${ts}${rand}`, terms_cursor: 0 };
}
