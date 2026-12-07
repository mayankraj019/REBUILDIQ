import type { DurableJobStatus } from '@/lib/db/state-machine';

export interface WorkBreakdown {
  pagesDiscovered: number;
  pagesCompleted: number;
  pagesFailed: number;
  screenshotsCaptured: number;
  viewportsTarget: number;
  aiAnalyzed: boolean;
  blueprintGenerated: boolean;
}

export interface ProgressSnapshot {
  completedUnits: number;
  totalUnits: number;
  percent: number;
  currentStageLabel: string;
  workBreakdown: WorkBreakdown;
}

/**
 * Deterministic work unit budget for a job:
 * - 1 unit: pre-flight validation / target resolution
 * - per discovered page: 1 unit for DOM/style extraction + N units for viewport captures
 * - 1 unit: AI architecture synthesis
 * - 1 unit: Blueprint & prompt bundle persistence
 */
export function calculateTotalWorkUnits(pagesCount: number, viewportsCount: number): number {
  const effectivePages = Math.max(1, pagesCount);
  const effectiveViewports = Math.max(1, viewportsCount);
  return 1 + effectivePages * (1 + effectiveViewports) + 2;
}

/**
 * Computes progress strictly from actually completed work units.
 * Never returns 100% until status is literally COMPLETED.
 */
export function computeRealProgressPercent(
  completedUnits: number,
  totalUnits: number,
  status: DurableJobStatus | string
): number {
  if (status === 'COMPLETED') {
    return 100;
  }
  if (status === 'PENDING') {
    return 0;
  }
  if (totalUnits <= 0) {
    return 0;
  }

  const clampedCompleted = Math.max(0, Math.min(completedUnits, totalUnits));
  const raw = Math.round((clampedCompleted / totalUnits) * 100);
  // Reserve 100% exclusively for COMPLETED state after durable persistence
  return Math.min(99, Math.max(0, raw));
}

export function defaultStageLabelForStatus(status: string): string {
  switch (status) {
    case 'PENDING':
      return 'Accepted request, preparing validation';
    case 'VALIDATING':
      return 'Running pre-flight URL & SSRF validation';
    case 'QUEUED':
      return 'Waiting in durable analysis queue';
    case 'INSPECTING':
      return 'Inspecting target pages in isolated browser context';
    case 'EXTRACTING_EVIDENCE':
      return 'Capturing DOM landmarks, computed styles & viewport screenshots';
    case 'ANALYZING_AI':
      return 'Synthesizing observed evidence into component architecture';
    case 'GENERATING_BLUEPRINT':
      return 'Building reconstruction blueprint & implementation prompts';
    case 'COMPLETED':
      return 'Analysis, blueprint & implementation prompts complete';
    case 'FAILED':
      return 'Analysis stopped due to error';
    case 'CANCELLED':
      return 'Analysis cancelled by user';
    default:
      return status;
  }
}

export function buildProgressSnapshot(params: {
  status: string;
  completedUnits: number;
  totalUnits: number;
  currentStageLabel?: string | null;
  workBreakdown: WorkBreakdown;
}): ProgressSnapshot {
  const safeTotal = Math.max(
    params.totalUnits,
    calculateTotalWorkUnits(
      params.workBreakdown.pagesDiscovered,
      params.workBreakdown.viewportsTarget
    )
  );
  const safeCompleted =
    params.status === 'COMPLETED'
      ? safeTotal
      : Math.max(0, Math.min(params.completedUnits, safeTotal));

  return {
    completedUnits: safeCompleted,
    totalUnits: safeTotal,
    percent: computeRealProgressPercent(safeCompleted, safeTotal, params.status),
    currentStageLabel:
      params.currentStageLabel || defaultStageLabelForStatus(params.status),
    workBreakdown: params.workBreakdown,
  };
}
