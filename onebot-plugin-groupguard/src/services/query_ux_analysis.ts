import { createHash } from 'node:crypto';
import { summarizeQueryRecords, type QueryRecord } from './query_delivery_observability';

type IssueKind = 'reply_regression' | 'latency_regression' | 'unconfirmed_replies';
export interface UxIssue {
  id: string;
  commandId: string;
  kind: IssueKind;
  priority: 'P1' | 'P2';
  affected: number;
  sampleCount: number;
  baselineCount: number;
  current: number;
  baseline: number | null;
  suggestedStage: string | null;
  evidenceIds: string[];
  acceptance: string;
}
export function detectUxIssues(current: QueryRecord[], previous: QueryRecord[]): UxIssue[] {
  const issues: UxIssue[] = [];
  const currentSummary = summarizeQueryRecords(current);
  const previousSummary = summarizeQueryRecords(previous);
  for (const command of currentSummary.commands) {
    if (command.finalizedAdmitted < 20) continue;
    const baseline = previousSummary.commands.find(item => item.commandId === command.commandId);
    const rows = current.filter(row=>row.commandId===command.commandId && row.admitted && row.outcome!=='pending');
    const bad = rows.filter(row=>row.outcome!=='success');
    const slow = rows.filter(row=>command.p95!==null && row.durationMs>=command.p95);
    const unconfirmed = rows.filter(row=>['no_reply','unknown','delivery_failed','interrupted'].includes(row.outcome));
    function add(kind: IssueKind, affected: QueryRecord[], value: number, before: number|null, acceptance: string) {
      const stages = summarizeQueryRecords(affected).stages.sort((a,b)=>b.averageMs-a.averageMs);
      issues.push({
        id: createHash('sha256').update(command.commandId+'\0'+kind).digest('hex').slice(0,16),
        commandId: command.commandId, kind, priority: affected.length>=20?'P1':'P2', affected: affected.length,
        sampleCount: command.finalizedAdmitted, baselineCount: baseline?.finalizedAdmitted || 0,
        current:value, baseline:before, suggestedStage:stages[0]?.stage || null,
        evidenceIds:affected.slice(0,8).map(row=>row.traceId), acceptance
      });
    }
    if (command.replyRate!==null && bad.length>=3 &&
        (command.replyRate<.9 || (baseline && baseline.finalizedAdmitted>=20 && baseline.replyRate!==null && baseline.replyRate-command.replyRate>=.1))) {
      add('reply_regression',bad,command.replyRate,baseline && baseline.finalizedAdmitted>=20?baseline.replyRate:null,
        'Compare the same command and similar load before/after the change; confirm improved effective replies without weakening risk controls.');
    }
    if (command.p95!==null && baseline && baseline.finalizedAdmitted>=20 && baseline.p95!==null &&
        baseline.p95>=100 && command.p95>=baseline.p95*1.5 && command.p95-baseline.p95>=250) {
      add('latency_regression',slow,command.p95,baseline.p95,
        'Reduce P95 under comparable load; maintain effective reply rate and existing rate/risk policies.');
    }
    if (unconfirmed.length>=3 && unconfirmed.length/command.finalizedAdmitted>=.1) {
      add('unconfirmed_replies',unconfirmed,unconfirmed.length/command.finalizedAdmitted,null,
        'Reproduce and classify unconfirmed sends, timeouts and dropped requests; do not blindly resend unknown outcomes.');
    }
  }
  return issues.sort((a,b)=>b.affected-a.affected || a.id.localeCompare(b.id)).slice(0,50);
}
