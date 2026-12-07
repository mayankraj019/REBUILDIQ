'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  CheckCircle2,
  Clock,
  AlertCircle,
  Monitor,
  Tablet,
  Smartphone,
  Trash2,
  Ban,
  ArrowRight,
  Layers,
  Type,
  Palette,
  LayoutGrid,
  Globe,
  AlertTriangle,
} from 'lucide-react';
import { AnalysisJobDetail, JobStatus } from '@/lib/analysis/types';
import { Button } from '@/components/ui/Button';
import { Progress } from '@/components/ui/Progress';
import { Tabs } from '@/components/ui/Tabs';
import { Dialog } from '@/components/ui/Dialog';
import { Alert } from '@/components/ui/Alert';
import { Skeleton } from '@/components/ui/Skeleton';
import { EmptyState } from '@/components/ui/EmptyState';
import { JobStatusBadge } from './JobStatusBadge';

interface RouteDisplayRow {
  key: string;
  url: string;
  depth: number;
  status: string;
  classification: string;
  httpStatus: number | null;
  pageTitle: string | null;
  layoutType: string | null;
  reason: string | null;
  hasEvidence: boolean;
  isEntryPage: boolean;
}

function buildRouteDisplayRows(job: AnalysisJobDetail): RouteDisplayRow[] {
  const discoveredByNormalized = new Map(
    (job.discoveredPages ?? []).map((dp) => [dp.normalizedUrl, dp])
  );
  const rows: RouteDisplayRow[] = [];
  const seenUrls = new Set<string>();

  if (job.discoveryCoverage?.routeInventory?.length) {
    for (const item of job.discoveryCoverage.routeInventory) {
      if (seenUrls.has(item.normalizedUrl)) continue;
      seenUrls.add(item.normalizedUrl);
      const dbRow = discoveredByNormalized.get(item.normalizedUrl);
      rows.push({
        key: dbRow?.id ?? `inv-${rows.length}-${item.normalizedUrl}`,
        url: item.finalUrl || item.url,
        depth: item.depth,
        status: dbRow?.status ?? item.status,
        classification: item.classification,
        httpStatus: dbRow?.httpStatus ?? item.httpStatus,
        pageTitle: dbRow?.pageTitle ?? item.pageTitle,
        layoutType: dbRow?.layoutType ?? item.layoutType,
        reason: item.reason ?? dbRow?.errorCode ?? item.errorCode ?? null,
        hasEvidence:
          dbRow?.hasEvidence ??
          (item.screenshotCount > 0 || item.status === 'COMPLETED'),
        isEntryPage: dbRow?.isEntryPage ?? item.isEntryPage,
      });
    }
  }

  for (const dp of job.discoveredPages ?? []) {
    if (seenUrls.has(dp.normalizedUrl)) continue;
    seenUrls.add(dp.normalizedUrl);
    rows.push({
      key: dp.id,
      url: dp.url,
      depth: dp.depth,
      status: dp.status,
      classification: dp.isEntryPage ? 'ENTRY' : dp.status,
      httpStatus: dp.httpStatus,
      pageTitle: dp.pageTitle,
      layoutType: dp.layoutType,
      reason: dp.reason ?? dp.errorCode ?? null,
      hasEvidence: dp.hasEvidence,
      isEntryPage: dp.isEntryPage,
    });
  }

  return rows;
}

function renderRouteStatusBadge(status: string) {
  switch (status) {
    case 'COMPLETED':
      return (
        <span className="inline-flex items-center space-x-1 text-[11px] font-mono px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200">
          <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
          <span>COMPLETED</span>
        </span>
      );
    case 'FAILED':
      return (
        <span className="inline-flex items-center space-x-1 text-[11px] font-mono px-2 py-0.5 rounded bg-rose-50 text-rose-800 border border-rose-200">
          <AlertCircle className="w-3 h-3" aria-hidden="true" />
          <span>FAILED</span>
        </span>
      );
    case 'SKIPPED':
      return (
        <span className="inline-flex items-center space-x-1 text-[11px] font-mono px-2 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200">
          <Ban className="w-3 h-3" aria-hidden="true" />
          <span>SKIPPED</span>
        </span>
      );
    default:
      return (
        <span className="inline-flex items-center text-[11px] font-mono px-2 py-0.5 rounded bg-cream-100 text-navy-500 border border-cream-300">
          {status}
        </span>
      );
  }
}

export interface AnalysisOverviewViewProps {
  job: AnalysisJobDetail;
}

type PreviewSimulationState = 'completed' | 'running' | 'failed' | 'loading';

const PIPELINE_STEPS = [
  { key: 'VALIDATING', label: 'Pre-flight SSRF & DNS' },
  { key: 'INSPECTING', label: 'Browser Inspection' },
  { key: 'EXTRACTING_EVIDENCE', label: 'Evidence Extraction' },
  { key: 'ANALYZING_AI', label: 'AI Synthesis' },
  { key: 'COMPLETED', label: 'Blueprint Ready' },
];

function getStepState(
  stepIndex: number,
  status: JobStatus
): 'done' | 'current' | 'failed' | 'pending' {
  if (status === 'COMPLETED') return 'done';
  if (status === 'FAILED' || status === 'CANCELLED') {
    return stepIndex === 0 ? 'failed' : 'pending';
  }
  const map: Record<string, number> = {
    PENDING: 0,
    VALIDATING: 0,
    QUEUED: 1,
    INSPECTING: 1,
    EXTRACTING_EVIDENCE: 2,
    ANALYZING_AI: 3,
    GENERATING_BLUEPRINT: 3,
  };
  const currentIdx = map[status] ?? 0;
  if (stepIndex < currentIdx) return 'done';
  if (stepIndex === currentIdx) return 'current';
  return 'pending';
}

export const AnalysisOverviewView: React.FC<AnalysisOverviewViewProps> = ({ job }) => {
  const router = useRouter();
  const [evidenceTab, setEvidenceTab] = useState<'typography' | 'colors' | 'dom' | 'screenshots'>('typography');
  const [previewState, setPreviewState] = useState<PreviewSimulationState>('completed');
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [isCancelling, setIsCancelling] = useState(false);
  const [actionMessage, setActionMessage] = useState<string | null>(null);

  const [polledSnapshot, setPolledSnapshot] = useState<{
    jobId: string;
    status: JobStatus;
    progressPercent: number;
    completedUnits: number;
    totalUnits: number;
    stageLabel: string | null;
    attemptCount: number;
    maxAttempts: number;
    errorCode: string | null;
    errorCategory: string | null;
    errorMessage: string | null;
    auditLogs: AnalysisJobDetail['auditLogs'];
  } | null>(null);
  const [cancelledJobId, setCancelledJobId] = useState<string | null>(null);

  const live = polledSnapshot?.jobId === job.id ? polledSnapshot : null;
  const cancelledLocal = cancelledJobId === job.id;
  const liveStatus: JobStatus = cancelledLocal ? 'CANCELLED' : (live?.status ?? job.status);
  const liveProgress = live?.progressPercent ?? job.progressPercent;
  const liveCompletedUnits = live?.completedUnits ?? (job.progressCompletedUnits ?? 0);
  const liveTotalUnits = live?.totalUnits ?? (job.progressTotalUnits ?? 0);
  const liveStageLabel = cancelledLocal
    ? 'Cancelled by user'
    : (live?.stageLabel ?? job.currentStageLabel ?? null);
  const liveAttemptCount = live?.attemptCount ?? (job.attemptCount ?? 0);
  const liveMaxAttempts = live?.maxAttempts ?? (job.maxAttempts ?? 3);
  const liveErrorCode = live?.errorCode !== undefined ? live.errorCode : job.errorCode;
  const liveErrorCategory =
    live?.errorCategory !== undefined ? live.errorCategory : (job.errorCategory ?? null);
  const liveErrorMessage =
    live?.errorMessage !== undefined ? live.errorMessage : job.errorMessage;
  const liveAuditLogs = live?.auditLogs ?? job.auditLogs;

  const isTerminalStatus = (s: JobStatus) =>
    s === 'COMPLETED' || s === 'FAILED' || s === 'CANCELLED';

  useEffect(() => {
    if (job.isPreviewFixture || isTerminalStatus(liveStatus)) {
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const poll = async () => {
      try {
        const res = await fetch(`/api/jobs/${job.id}/status`, { cache: 'no-store' });
        if (!res.ok || cancelled) return;
        const payload = await res.json().catch(() => null);
        const snap = payload?.data;
        if (!snap || cancelled) return;

        const nextStatus = snap.job.status as JobStatus;
        setPolledSnapshot({
          jobId: job.id,
          status: nextStatus,
          progressPercent: snap.progress.percent,
          completedUnits: snap.progress.completedUnits,
          totalUnits: snap.progress.totalUnits,
          stageLabel: snap.progress.currentStageLabel,
          attemptCount: snap.job.attemptCount ?? 0,
          maxAttempts: snap.job.maxAttempts ?? 3,
          errorCode: snap.job.errorCode ?? null,
          errorCategory: snap.job.errorCategory ?? null,
          errorMessage: snap.job.errorMessage ?? null,
          auditLogs: Array.isArray(snap.auditLogs) ? snap.auditLogs : job.auditLogs,
        });

        if (isTerminalStatus(nextStatus)) {
          router.refresh();
          return;
        }

        const nextInterval = Math.max(1500, Number(snap.pollAfterMs) || 2000);
        timer = setTimeout(poll, nextInterval);
      } catch {
        if (!cancelled) {
          timer = setTimeout(poll, 3000);
        }
      }
    };

    timer = setTimeout(poll, 1500);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [job.id, job.isPreviewFixture, job.auditLogs, liveStatus, router]);

  const effectiveStatus: JobStatus = job.isPreviewFixture
    ? previewState === 'running'
      ? 'INSPECTING'
      : previewState === 'failed'
      ? 'FAILED'
      : 'COMPLETED'
    : liveStatus;

  const effectiveProgress = job.isPreviewFixture
    ? previewState === 'running'
      ? 45
      : previewState === 'failed'
      ? 15
      : 100
    : liveProgress;

  const firstEvidence = job.evidence[0] || null;

  const handleDisconnectedJobAction = (actionName: string) => {
    setDeleteDialogOpen(false);
    setActionMessage(
      `${actionName} is disabled in Preview Fixture mode. Submit a live URL from New Analysis to test real orchestration.`
    );
  };

  const handleCancelJob = async () => {
    if (job.isPreviewFixture) {
      handleDisconnectedJobAction('Preview job cancellation');
      return;
    }

    setIsCancelling(true);
    setActionMessage(null);
    try {
      const res = await fetch(`/api/jobs/${job.id}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'Cancelled by user from analysis overview' }),
      });
      const payload = await res.json().catch(() => null);
      if (!res.ok || !payload?.success) {
        setActionMessage(payload?.error?.message || 'Unable to cancel analysis job.');
        return;
      }
      setCancelledJobId(job.id);
      router.refresh();
    } catch {
      setActionMessage('Network error while attempting to cancel analysis job.');
    } finally {
      setIsCancelling(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (job.isPreviewFixture) {
      handleDisconnectedJobAction('Preview analysis deletion');
      return;
    }

    setIsDeleting(true);
    setActionMessage(null);
    try {
      const res = await fetch(`/api/jobs/${job.id}`, { method: 'DELETE' });
      const payload = await res.json().catch(() => null);
      if (!res.ok || !payload?.success) {
        setDeleteDialogOpen(false);
        setActionMessage(
          payload?.error?.message || 'Unable to delete this analysis record.'
        );
        setIsDeleting(false);
        return;
      }
      router.push('/history');
    } catch {
      setDeleteDialogOpen(false);
      setActionMessage('Network error while attempting to delete analysis record.');
      setIsDeleting(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Preview-Only Component State Switcher (for testing Loading, Running, Failed, Completed UI states) */}
      {job.isPreviewFixture && (
        <div className="bg-white rounded-lg border border-cream-300 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <p className="text-xs font-semibold text-navy-500">
              Preview Component State Inspector
            </p>
            <p className="text-[11px] text-navy-400">
              Switch UI states below to verify loading skeletons, in-progress tracking, error banners, and populated evidence views.
            </p>
          </div>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Preview UI states">
            {(
              [
                { id: 'completed', label: 'Completed' },
                { id: 'running', label: 'In Progress' },
                { id: 'failed', label: 'SSRF / Failed' },
                { id: 'loading', label: 'Loading State' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setPreviewState(opt.id)}
                className={`px-2.5 py-1 rounded text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy-500 ${
                  previewState === opt.id
                    ? 'bg-coral-500 text-white'
                    : 'bg-cream-100 text-navy-500 hover:bg-cream-200 border border-cream-300'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {actionMessage && (
        <Alert variant="info" title="Backend endpoint awaiting Phases 3–4" onClose={() => setActionMessage(null)}>
          {actionMessage}
        </Alert>
      )}

      {/* Simulated Loading Skeleton View (when toggled in preview mode) */}
      {job.isPreviewFixture && previewState === 'loading' ? (
        <div className="space-y-6" aria-label="Loading analysis details">
          <div className="bg-white rounded-lg border border-cream-300 p-6 space-y-4">
            <Skeleton className="h-5 w-48" />
            <Skeleton className="h-3 w-full" />
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 pt-2">
              <Skeleton className="h-12" />
              <Skeleton className="h-12" />
              <Skeleton className="h-12" />
              <Skeleton className="h-12" />
              <Skeleton className="h-12" />
            </div>
          </div>
          <div className="bg-white rounded-lg border border-cream-300 p-6 space-y-4">
            <Skeleton className="h-6 w-64" />
            <Skeleton className="h-44 w-full" />
          </div>
        </div>
      ) : (
        <>
          {/* Pipeline Status & Progress Panel */}
          <section
            aria-labelledby="pipeline-status-heading"
            className="bg-white rounded-lg border border-cream-300 p-5 sm:p-6 space-y-5"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-center space-x-3">
                <h2 id="pipeline-status-heading" className="text-base font-bold text-navy-500">
                  Execution Progress
                </h2>
                <JobStatusBadge status={effectiveStatus} />
              </div>

              <div className="flex items-center space-x-2">
                {!isTerminalStatus(effectiveStatus) && (
                  <Button
                    variant="outline"
                    size="sm"
                    isLoading={isCancelling}
                    leftIcon={<Ban className="w-3.5 h-3.5" />}
                    onClick={handleCancelJob}
                  >
                    Cancel Job
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="sm"
                  leftIcon={<Trash2 className="w-3.5 h-3.5 text-red-600" />}
                  onClick={() => setDeleteDialogOpen(true)}
                  className="text-red-700 hover:bg-red-50"
                >
                  Delete
                </Button>
              </div>
            </div>

            <Progress
              value={effectiveProgress}
              showPercent
              label={
                effectiveStatus === 'COMPLETED'
                  ? 'Pipeline complete — empirical evidence & blueprint ready'
                  : effectiveStatus === 'FAILED'
                  ? `Execution halted${liveErrorCategory ? ` (${liveErrorCategory})` : ''}`
                  : effectiveStatus === 'CANCELLED'
                  ? 'Analysis cancelled'
                  : liveTotalUnits > 0
                  ? `${liveCompletedUnits}/${liveTotalUnits} work units · ${
                      liveStageLabel || 'Inspecting in background worker'
                    }`
                  : liveStageLabel || 'Queued for background worker inspection'
              }
            />

            {!job.isPreviewFixture && liveAttemptCount > 0 && (
              <p className="text-[11px] font-mono text-navy-400">
                Attempt {liveAttemptCount} of {liveMaxAttempts}
                {effectiveStatus === 'QUEUED' && liveErrorCode
                  ? ` · Last failure: ${liveErrorCode} (waiting backoff retry)`
                  : ''}
              </p>
            )}

            {/* Step Indicators */}
            <ol className="grid grid-cols-1 sm:grid-cols-5 gap-3 pt-1">
              {PIPELINE_STEPS.map((step, idx) => {
                const state = getStepState(idx, effectiveStatus);
                return (
                  <li
                    key={step.key}
                    className={`p-3 rounded-md border text-xs flex items-center sm:flex-col sm:items-start gap-2.5 ${
                      state === 'done'
                        ? 'bg-emerald-50/50 border-emerald-200 text-emerald-900'
                        : state === 'current'
                        ? 'bg-coral-50 border-coral-300 text-navy-500 font-semibold'
                        : state === 'failed'
                        ? 'bg-red-50 border-red-200 text-red-900'
                        : 'bg-cream-50/50 border-cream-200 text-navy-400'
                    }`}
                  >
                    {state === 'done' ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" aria-hidden="true" />
                    ) : state === 'failed' ? (
                      <AlertCircle className="w-4 h-4 text-red-600 shrink-0" aria-hidden="true" />
                    ) : (
                      <Clock
                        className={`w-4 h-4 shrink-0 ${
                          state === 'current' ? 'text-coral-500' : 'text-navy-300'
                        }`}
                        aria-hidden="true"
                      />
                    )}
                    <span>{step.label}</span>
                  </li>
                );
              })}
            </ol>

            {/* Error / Cancelled State Detail */}
            {effectiveStatus === 'FAILED' && (
              <Alert
                variant="error"
                title={
                  liveErrorCode
                    ? `${liveErrorCode}${liveErrorCategory ? ` (${liveErrorCategory})` : ''}`
                    : 'ANALYSIS_FAILED'
                }
              >
                {liveErrorMessage ||
                  'Target resolution matched a restricted subnet (169.254.169.254 / loopback) or timed out during controlled browser navigation. Re-check the destination URL and retry.'}
              </Alert>
            )}
            {effectiveStatus === 'CANCELLED' && (
              <Alert variant="warning" title="JOB_CANCELLED">
                This analysis job was cancelled before completion. No further worker retries will run.
              </Alert>
            )}

            {/* Next Step Banner when Completed */}
            {effectiveStatus === 'COMPLETED' && job.blueprint && (
              <div className="pt-2 border-t border-cream-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <p className="text-xs text-navy-400">
                  Empirical page evidence captured. Review inferred architecture or jump straight to prompts.
                </p>
                <div className="flex items-center space-x-2.5 shrink-0">
                  <Link href={`/analysis/${job.id}/blueprint`}>
                    <Button variant="outline" size="sm">
                      Open Blueprint Viewer
                    </Button>
                  </Link>
                  <Link href={`/analysis/${job.id}/prompts`}>
                    <Button variant="primary" size="sm" rightIcon={<ArrowRight className="w-3.5 h-3.5" />}>
                      Edit Prompts
                    </Button>
                  </Link>
                </div>
              </div>
            )}
          </section>

          {/* Observed Ground Truth Inspector */}
          <section
            aria-labelledby="observed-evidence-heading"
            className="bg-white rounded-lg border border-cream-300 p-5 sm:p-6 space-y-5"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <div className="flex items-center space-x-2.5">
                  <h2 id="observed-evidence-heading" className="text-base font-bold text-navy-500">
                    Observed Ground Truth Inspector
                  </h2>
                  <span className="text-[11px] font-mono uppercase tracking-wider px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200">
                    Observed Evidence
                  </span>
                </div>
                <p className="text-xs text-navy-400 mt-1">
                  Measured DOM and computed CSS signals — strictly separated from AI inferences.
                </p>
              </div>
              {firstEvidence && effectiveStatus === 'COMPLETED' && (
                <div className="text-xs font-mono text-navy-400">
                  {firstEvidence.domNodeCount} DOM nodes captured
                </div>
              )}
            </div>

            {effectiveStatus !== 'COMPLETED' || !firstEvidence ? (
              <EmptyState
                icon={<Layers className="w-6 h-6 text-navy-400" />}
                title={
                  effectiveStatus === 'FAILED'
                    ? 'No evidence extracted'
                    : 'Waiting for browser evidence capture'
                }
                description={
                  effectiveStatus === 'FAILED'
                    ? 'Inspection halted before DOM and style extraction completed.'
                    : 'Typography, palette clusters, semantic DOM outline, and viewport screenshots appear once the browser worker finishes inspection.'
                }
              />
            ) : (
              <div className="space-y-5">
                <Tabs
                  activeTab={evidenceTab}
                  onChange={(t) => setEvidenceTab(t as typeof evidenceTab)}
                  tabs={[
                    {
                      id: 'typography',
                      label: 'Typography',
                      icon: <Type className="w-3.5 h-3.5" />,
                      count: firstEvidence.typography.length,
                    },
                    {
                      id: 'colors',
                      label: 'Color Palette',
                      icon: <Palette className="w-3.5 h-3.5" />,
                      count: firstEvidence.colors.length,
                    },
                    {
                      id: 'dom',
                      label: 'DOM & Spacing',
                      icon: <LayoutGrid className="w-3.5 h-3.5" />,
                      count: firstEvidence.domOutline.length,
                    },
                    {
                      id: 'screenshots',
                      label: 'Viewports',
                      icon: <Monitor className="w-3.5 h-3.5" />,
                      count: firstEvidence.screenshots.length,
                    },
                  ]}
                />

                {/* Typography Tab */}
                {evidenceTab === 'typography' && (
                  <div className="divide-y divide-cream-200 border border-cream-200 rounded-md">
                    {firstEvidence.typography.map((item, i) => (
                      <div
                        key={i}
                        className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                      >
                        <div className="space-y-1">
                          <span className="text-xs font-semibold text-navy-500">{item.role}</span>
                          <p className="text-xs font-mono text-navy-400">
                            {item.fontFamily} &middot; {item.fontSize} / {item.lineHeight} &middot; w{item.fontWeight}
                          </p>
                        </div>
                        {item.sampleText && (
                          <p className="text-sm text-navy-500 font-medium truncate max-w-md">
                            &ldquo;{item.sampleText}&rdquo;
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {/* Colors Tab */}
                {evidenceTab === 'colors' && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                    {firstEvidence.colors.map((swatch, i) => (
                      <div
                        key={i}
                        className="flex items-center space-x-3 p-3 rounded-md border border-cream-300 bg-cream-50/40"
                      >
                        <div
                          className="w-10 h-10 rounded border border-cream-400 shrink-0"
                          style={{ backgroundColor: swatch.hex }}
                          aria-hidden="true"
                        />
                        <div className="min-w-0">
                          <div className="flex items-center space-x-2">
                            <span className="font-mono text-xs font-bold text-navy-500">
                              {swatch.hex}
                            </span>
                            {swatch.frequencyPercent !== undefined && (
                              <span className="text-[11px] font-mono text-navy-400">
                                ({swatch.frequencyPercent}%)
                              </span>
                            )}
                          </div>
                          <p className="text-xs text-navy-400 truncate">{swatch.usage}</p>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {/* DOM & Spacing Tab */}
                {evidenceTab === 'dom' && (
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                    <div className="space-y-2.5">
                      <h3 className="text-xs font-semibold uppercase tracking-wider text-navy-400">
                        Semantic Landmark Outline
                      </h3>
                      <div className="border border-cream-200 rounded-md divide-y divide-cream-200">
                        {firstEvidence.domOutline.map((node, i) => (
                          <div key={i} className="p-3 flex items-center justify-between text-xs">
                            <div className="flex items-center space-x-2 min-w-0">
                              <code className="px-1.5 py-0.5 rounded bg-navy-500 text-white font-mono text-[11px]">
                                &lt;{node.tag}&gt;
                              </code>
                              <span className="text-navy-500 truncate">{node.label}</span>
                            </div>
                            <span className="font-mono text-navy-400 shrink-0 ml-2">
                              {node.childrenCount} children
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="space-y-2.5">
                      <h3 className="text-xs font-semibold uppercase tracking-wider text-navy-400">
                        Computed Spacing &amp; Layout Metrics
                      </h3>
                      <div className="border border-cream-200 rounded-md divide-y divide-cream-200">
                        {firstEvidence.spacing.map((metric, i) => (
                          <div key={i} className="p-3 flex items-center justify-between text-xs gap-3">
                            <div>
                              <p className="font-semibold text-navy-500">{metric.token}</p>
                              <p className="font-mono text-[11px] text-navy-400">{metric.context}</p>
                            </div>
                            <span className="font-mono font-bold text-navy-500 shrink-0">
                              {metric.value}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                )}

                {/* Screenshots / Viewports Tab */}
                {evidenceTab === 'screenshots' && (
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                    {firstEvidence.screenshots.map((shot) => {
                      const Icon =
                        shot.viewportType === 'MOBILE'
                          ? Smartphone
                          : shot.viewportType === 'TABLET'
                          ? Tablet
                          : Monitor;

                      return (
                        <div
                          key={shot.id}
                          className="rounded-md border border-cream-300 bg-cream-50 p-4 space-y-3"
                        >
                          <div className="flex items-center justify-between">
                            <span className="inline-flex items-center space-x-1.5 text-xs font-bold text-navy-500">
                              <Icon className="w-3.5 h-3.5 text-coral-500" aria-hidden="true" />
                              <span>{shot.viewportType}</span>
                            </span>
                            <span className="text-[11px] font-mono text-navy-400">
                              {shot.width} &times; {shot.height}
                            </span>
                          </div>

                          <div className="aspect-[16/10] rounded border border-dashed border-cream-400 bg-white flex flex-col items-center justify-center p-4 text-center">
                            <Icon className="w-6 h-6 text-navy-300 mb-2" aria-hidden="true" />
                            <p className="text-xs font-medium text-navy-500">
                              {shot.storageKey.startsWith('preview-fixture://')
                                ? 'Viewport capture slot (Preview Fixture)'
                                : `Stored artifact: ${shot.storageKey}`}
                            </p>
                            <p className="text-[11px] text-navy-400 mt-1">
                              Live PNG rendering connects once Phase 3 storage driver is wired.
                            </p>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Discovered Routes & Coverage */}
          {(job.discoveryCoverage || (job.discoveredPages && job.discoveredPages.length > 0)) && (
            <section
              aria-labelledby="route-coverage-heading"
              className="bg-white rounded-lg border border-cream-300 p-5 sm:p-6 space-y-5"
            >
              {(() => {
                const coverage = job.discoveryCoverage ?? null;
                const routeRows = buildRouteDisplayRows(job);
                const maxRowsToRender = 50;
                const visibleRows = routeRows.slice(0, maxRowsToRender);

                return (
                  <>
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <h2
                            id="route-coverage-heading"
                            className="text-base font-bold text-navy-500"
                          >
                            Discovered Routes &amp; Coverage
                          </h2>
                          <span className="text-[11px] font-mono uppercase tracking-wider px-2 py-0.5 rounded bg-amber-50 text-amber-900 border border-amber-200">
                            Partial / Controlled Coverage
                          </span>
                        </div>
                        <p className="text-xs text-navy-400 mt-1">
                          Same-site route inventory governed by SSRF egress controls, depth bounds, and page limits.
                        </p>
                      </div>
                      {coverage && (
                        <div className="text-xs font-mono text-navy-400">
                          {coverage.inspectedPagesCount} inspected &middot; depth &le; {coverage.crawlDepthLimit} &middot; cap {coverage.maxPagesLimit}
                        </div>
                      )}
                    </div>

                    {coverage && (
                      <>
                        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
                          <div className="p-3 rounded-md bg-cream-50 border border-cream-200">
                            <div className="text-[11px] text-navy-400">Inspected</div>
                            <div className="text-sm font-mono font-bold text-navy-500 mt-0.5">
                              {coverage.inspectedPagesCount}
                            </div>
                          </div>
                          <div className="p-3 rounded-md bg-cream-50 border border-cream-200">
                            <div className="text-[11px] text-navy-400">Failed</div>
                            <div className="text-sm font-mono font-bold text-navy-500 mt-0.5">
                              {coverage.failedPagesCount}
                            </div>
                          </div>
                          <div className="p-3 rounded-md bg-cream-50 border border-cream-200">
                            <div className="text-[11px] text-navy-400">Skipped</div>
                            <div className="text-sm font-mono font-bold text-navy-500 mt-0.5">
                              {coverage.skippedPagesCount}
                            </div>
                          </div>
                          <div className="p-3 rounded-md bg-cream-50 border border-cream-200">
                            <div className="text-[11px] text-navy-400">External Ignored</div>
                            <div className="text-sm font-mono font-bold text-navy-500 mt-0.5">
                              {coverage.externalLinksIgnoredCount}
                            </div>
                          </div>
                          <div className="p-3 rounded-md bg-cream-50 border border-cream-200">
                            <div className="text-[11px] text-navy-400">Duplicates Collapsed</div>
                            <div className="text-sm font-mono font-bold text-navy-500 mt-0.5">
                              {coverage.duplicateLinksCollapsedCount}
                            </div>
                          </div>
                          <div className="p-3 rounded-md bg-cream-50 border border-cream-200">
                            <div className="text-[11px] text-navy-400">Security Blocked</div>
                            <div className="text-sm font-mono font-bold text-navy-500 mt-0.5">
                              {coverage.securityBlockedCount}
                            </div>
                          </div>
                        </div>

                        {(coverage.limitations.length > 0 || coverage.dynamicNavigationDetected) && (
                          <div className="rounded-md border border-amber-200 bg-amber-50/70 p-3.5 space-y-1.5">
                            <div className="flex items-center space-x-2 text-xs font-semibold text-amber-900">
                              <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
                              <span>
                                Coverage Boundaries &amp; Limitations
                                {coverage.limitsHit.length > 0
                                  ? ` (Limits reached: ${coverage.limitsHit.join(', ')})`
                                  : ''}
                              </span>
                            </div>
                            <ul className="list-disc pl-5 text-xs text-amber-900/90 space-y-0.5">
                              {coverage.dynamicNavigationDetected && (
                                <li>
                                  Client-side navigation signals detected
                                  {coverage.frameworkHint ? ` (${coverage.frameworkHint})` : ''}; non-link state transitions were not synthetically clicked.
                                </li>
                              )}
                              {coverage.limitations.map((item, idx) => (
                                <li key={idx}>{item}</li>
                              ))}
                            </ul>
                          </div>
                        )}

                        {(coverage.layoutSummary.commonLayouts.length > 0 ||
                          coverage.layoutSummary.recurringComponents.length > 0) && (
                          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                            <div className="space-y-2">
                              <h3 className="text-xs font-semibold uppercase tracking-wider text-navy-400">
                                Common Page Layouts
                              </h3>
                              <div className="flex flex-wrap gap-2">
                                {coverage.layoutSummary.commonLayouts.map((layout) => (
                                  <span
                                    key={layout.layoutType}
                                    className="inline-flex items-center space-x-1.5 text-xs px-2.5 py-1 rounded-md border border-cream-300 bg-cream-50 text-navy-500"
                                  >
                                    <LayoutGrid className="w-3 h-3 text-coral-500" aria-hidden="true" />
                                    <span className="font-medium">{layout.layoutType}</span>
                                    <span className="font-mono text-[11px] text-navy-400">
                                      &times;{layout.count}
                                    </span>
                                  </span>
                                ))}
                              </div>
                            </div>
                            <div className="space-y-2">
                              <h3 className="text-xs font-semibold uppercase tracking-wider text-navy-400">
                                Recurring Components
                              </h3>
                              <div className="flex flex-wrap gap-2">
                                {coverage.layoutSummary.recurringComponents.map((comp) => (
                                  <span
                                    key={comp.component}
                                    className="inline-flex items-center space-x-1.5 text-xs px-2.5 py-1 rounded-md border border-cream-300 bg-cream-50 text-navy-500"
                                  >
                                    <span className="font-mono font-medium">{comp.component}</span>
                                    <span className="font-mono text-[11px] text-navy-400">
                                      {comp.pageCount}/{comp.totalInspected} ({comp.frequencyPercent}%)
                                    </span>
                                    {comp.sharedShell && (
                                      <span className="text-[10px] font-mono uppercase px-1.5 py-0.2 rounded bg-emerald-100 text-emerald-800">
                                        Shared
                                      </span>
                                    )}
                                  </span>
                                ))}
                              </div>
                            </div>
                          </div>
                        )}
                      </>
                    )}

                    {visibleRows.length > 0 && (
                      <div className="border border-cream-200 rounded-md overflow-hidden">
                        <div className="max-h-96 overflow-x-auto overflow-y-auto">
                          <table className="min-w-full divide-y divide-cream-200 text-xs">
                            <thead className="bg-cream-50 text-navy-400 uppercase tracking-wider text-[11px]">
                              <tr>
                                <th scope="col" className="px-3 py-2 text-left font-semibold">
                                  Route
                                </th>
                                <th scope="col" className="px-3 py-2 text-left font-semibold">
                                  Depth
                                </th>
                                <th scope="col" className="px-3 py-2 text-left font-semibold">
                                  Status
                                </th>
                                <th scope="col" className="px-3 py-2 text-left font-semibold">
                                  HTTP
                                </th>
                                <th scope="col" className="px-3 py-2 text-left font-semibold">
                                  Reason / Notes
                                </th>
                                <th scope="col" className="px-3 py-2 text-left font-semibold">
                                  Evidence
                                </th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-cream-200 bg-white">
                              {visibleRows.map((row) => (
                                <tr key={row.key} className="hover:bg-cream-50/40">
                                  <td className="px-3 py-2.5 max-w-xs">
                                    <div className="flex items-center space-x-1.5 min-w-0">
                                      <Globe
                                        className="w-3.5 h-3.5 text-navy-300 shrink-0"
                                        aria-hidden="true"
                                      />
                                      <span className="font-mono text-navy-500 truncate">
                                        {row.url}
                                      </span>
                                      {row.isEntryPage && (
                                        <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-navy-100 text-navy-500 shrink-0">
                                          Entry
                                        </span>
                                      )}
                                    </div>
                                    {(row.pageTitle || row.layoutType) && (
                                      <div className="text-[11px] text-navy-400 mt-0.5 truncate pl-5">
                                        {row.pageTitle ?? ''}
                                        {row.pageTitle && row.layoutType ? ' · ' : ''}
                                        {row.layoutType ?? ''}
                                      </div>
                                    )}
                                  </td>
                                  <td className="px-3 py-2.5 font-mono text-navy-500 whitespace-nowrap">
                                    d{row.depth}
                                  </td>
                                  <td className="px-3 py-2.5 whitespace-nowrap">
                                    {renderRouteStatusBadge(row.status)}
                                  </td>
                                  <td className="px-3 py-2.5 font-mono text-navy-400 whitespace-nowrap">
                                    {row.httpStatus ?? '—'}
                                  </td>
                                  <td className="px-3 py-2.5 text-navy-400 max-w-[200px] truncate">
                                    {row.reason ?? '—'}
                                  </td>
                                  <td className="px-3 py-2.5 whitespace-nowrap">
                                    {row.hasEvidence ? (
                                      <span className="text-[11px] font-medium text-emerald-700">
                                        Linked
                                      </span>
                                    ) : (
                                      <span className="text-[11px] text-navy-300">—</span>
                                    )}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                        {routeRows.length > maxRowsToRender && (
                          <div className="px-3 py-2 bg-cream-50 border-t border-cream-200 text-[11px] text-navy-400">
                            Showing first {maxRowsToRender} of {routeRows.length} discovered routes.
                          </div>
                        )}
                      </div>
                    )}
                  </>
                );
              })()}
            </section>
          )}

          {/* Extracted Design Evidence, Provenance & Uncertainties */}
          {job.siteEvidence && (
            <section
              aria-labelledby="design-evidence-heading"
              className="bg-white rounded-lg border border-cream-300 p-5 sm:p-6 space-y-5"
            >
              {(() => {
                const ev = job.siteEvidence;
                return (
                  <>
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <h2
                            id="design-evidence-heading"
                            className="text-base font-bold text-navy-500"
                          >
                            Extracted Design Evidence &amp; Provenance
                          </h2>
                          <span className="text-[11px] font-mono uppercase tracking-wider px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200">
                            Schema v{ev.schemaVersion} &middot; Observed vs Inferred
                          </span>
                        </div>
                        <p className="text-xs text-navy-400 mt-1">
                          Browser-measured layout widths, grids/flexbox, controls, responsive shifts, media, interactions, and explicit uncertainties.
                        </p>
                      </div>
                      <div className="text-xs font-mono text-navy-400">
                        {ev.pageCount} page(s) &middot; {ev.viewportsTested.join(', ')}
                      </div>
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                      <div className="p-3 rounded-md bg-cream-50 border border-cream-200">
                        <div className="text-[11px] text-navy-400">Exact Computed Styles</div>
                        <div className="text-sm font-mono font-bold text-navy-500 mt-0.5">
                          {ev.directVsInferredManifest.exactComputedCount}
                        </div>
                      </div>
                      <div className="p-3 rounded-md bg-cream-50 border border-cream-200">
                        <div className="text-[11px] text-navy-400">Exact DOM &amp; Probes</div>
                        <div className="text-sm font-mono font-bold text-navy-500 mt-0.5">
                          {ev.directVsInferredManifest.exactDomCount}
                        </div>
                      </div>
                      <div className="p-3 rounded-md bg-cream-50 border border-cream-200">
                        <div className="text-[11px] text-navy-400">Derived Estimates</div>
                        <div className="text-sm font-mono font-bold text-navy-500 mt-0.5">
                          {ev.directVsInferredManifest.derivedEstimateCount}
                        </div>
                      </div>
                      <div className="p-3 rounded-md bg-cream-50 border border-cream-200">
                        <div className="text-[11px] text-navy-400">Inferred Patterns</div>
                        <div className="text-sm font-mono font-bold text-navy-500 mt-0.5">
                          {ev.directVsInferredManifest.inferredPatternCount}
                        </div>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
                      <div className="p-3.5 rounded-md border border-cream-200 bg-cream-50/40 space-y-2">
                        <h3 className="font-semibold uppercase tracking-wider text-navy-400 text-[11px]">
                          Layout Widths &amp; Grid / Flexbox ({ev.layoutWidths.length} widths, {ev.gridAndFlexStructures.length} containers)
                        </h3>
                        {ev.layoutWidths.slice(0, 5).map((lw, i) => (
                          <div key={i} className="flex justify-between gap-2 font-mono text-[11px]">
                            <span className="text-navy-500 truncate">{lw.provenance.selectorHint}</span>
                            <span className="text-navy-400 shrink-0">
                              {lw.renderedWidthPx}px (max {lw.cssMaxWidth})
                            </span>
                          </div>
                        ))}
                        {ev.gridAndFlexStructures.slice(0, 4).map((gf, i) => (
                          <div key={`gf-${i}`} className="flex justify-between gap-2 font-mono text-[11px] text-navy-400">
                            <span className="truncate">
                              {gf.display} &middot; {gf.provenance.selectorHint}
                            </span>
                            <span className="shrink-0">
                              {gf.trackCountEstimate ? `${gf.trackCountEstimate} cols` : gf.flexDirection || 'flow'} &middot; gap {gf.gap ?? 'none'}
                            </span>
                          </div>
                        ))}
                      </div>

                      <div className="p-3.5 rounded-md border border-cream-200 bg-cream-50/40 space-y-2">
                        <h3 className="font-semibold uppercase tracking-wider text-navy-400 text-[11px]">
                          Shared vs Page-Specific Components
                        </h3>
                        <div className="flex flex-wrap gap-1.5">
                          {ev.sharedComponents.map((sc) => (
                            <span
                              key={sc.componentSignature}
                              className="inline-flex items-center space-x-1 px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200 font-mono text-[11px]"
                            >
                              <span>{sc.componentName}</span>
                              <span>
                                ({sc.pageCount}/{sc.totalPagesInspected})
                              </span>
                            </span>
                          ))}
                          {ev.sharedComponents.length === 0 && (
                            <span className="text-navy-400">No repeated cross-page components verified.</span>
                          )}
                        </div>
                        <div className="pt-1 space-y-1">
                          {ev.pageSpecificSections.slice(0, 4).map((ps) => (
                            <div key={ps.pageUrl} className="text-[11px] text-navy-500 truncate">
                              <span className="font-mono text-navy-400">{ps.pageUrl}:</span>{' '}
                              {ps.sections.length} route section(s)
                            </div>
                          ))}
                        </div>
                      </div>

                      <div className="p-3.5 rounded-md border border-cream-200 bg-cream-50/40 space-y-2">
                        <h3 className="font-semibold uppercase tracking-wider text-navy-400 text-[11px]">
                          Buttons, Forms &amp; Media ({ev.buttons.length} buttons, {ev.formControls.length} forms, {ev.mediaReferences.length} media)
                        </h3>
                        <div className="space-y-1">
                          {ev.headerPatterns.slice(0, 2).map((hp, i) => (
                            <div key={`hp-${i}`} className="text-[11px] text-navy-500 font-mono">
                              Header ({hp.position}): {hp.navLinkCount} nav link(s), {hp.heightPx}px tall
                            </div>
                          ))}
                          {ev.footerPatterns.slice(0, 1).map((fp, i) => (
                            <div key={`fp-${i}`} className="text-[11px] text-navy-500 font-mono">
                              Footer (~{fp.columnCountEstimate} cols): {fp.linkCount} link(s), {fp.heightPx}px tall
                            </div>
                          ))}
                          {ev.responsiveComparison.observedShifts.slice(0, 3).map((shift, i) => (
                            <div key={`sh-${i}`} className="text-[11px] text-navy-400">
                              &bull; {shift}
                            </div>
                          ))}
                        </div>
                      </div>

                      <div className="p-3.5 rounded-md border border-cream-200 bg-cream-50/40 space-y-2">
                        <h3 className="font-semibold uppercase tracking-wider text-navy-400 text-[11px]">
                          Visible Interactions ({ev.visibleInteractions.length})
                        </h3>
                        <div className="space-y-1 max-h-36 overflow-y-auto">
                          {ev.visibleInteractions.slice(0, 6).map((vi, i) => (
                            <div key={i} className="text-[11px] text-navy-500">
                              <span className="font-mono font-semibold">[{vi.probeMode}]</span>{' '}
                              {vi.triggerLabel}: <span className="text-navy-400">{vi.observedOutcome}</span>
                            </div>
                          ))}
                          {ev.visibleInteractions.length === 0 && (
                            <span className="text-[11px] text-navy-400">No interactive controls detected.</span>
                          )}
                        </div>
                      </div>
                    </div>

                    {ev.uncertainties.length > 0 && (
                      <div className="rounded-md border border-amber-200 bg-amber-50/70 p-3.5 space-y-1.5">
                        <div className="flex items-center space-x-2 text-xs font-semibold text-amber-900">
                          <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
                          <span>Reported Uncertainties &amp; Unobservable Scope</span>
                        </div>
                        <ul className="list-disc pl-5 text-xs text-amber-900/90 space-y-0.5">
                          {ev.uncertainties.map((u, idx) => (
                            <li key={idx}>
                              <span className="font-mono">[{u.category}]</span> {u.message}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </>
                );
              })()}
            </section>
          )}

          {/* Structured Execution Audit Log */}
          <section
            aria-labelledby="audit-log-heading"
            className="bg-white rounded-lg border border-cream-300 p-5 sm:p-6 space-y-4"
          >
            <h2 id="audit-log-heading" className="text-sm font-bold text-navy-500">
              Job Audit Log
            </h2>

            {liveAuditLogs.length === 0 ? (
              <p className="text-xs text-navy-400">No audit log events recorded yet.</p>
            ) : (
              <div className="bg-navy-500 text-cream-100 rounded-md p-4 font-mono text-xs space-y-2 overflow-x-auto">
                {liveAuditLogs.map((entry) => (
                  <div key={entry.id} className="flex items-start space-x-3">
                    <span className="text-cream-300/70 shrink-0">
                      {new Date(entry.timestamp).toLocaleTimeString()}
                    </span>
                    <span className="text-coral-400 font-semibold shrink-0">[{entry.stage}]</span>
                    <span className="text-cream-100">{entry.message}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {/* Delete Confirmation Dialog */}
      <Dialog
        isOpen={deleteDialogOpen}
        onClose={() => setDeleteDialogOpen(false)}
        title="Delete analysis record?"
        description="This action deletes the analysis record, captured page evidence, screenshots, and blueprints."
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setDeleteDialogOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              size="sm"
              isLoading={isDeleting}
              onClick={handleConfirmDelete}
            >
              Confirm Delete
            </Button>
          </>
        }
      >
        <p className="text-sm text-navy-400">
          Target: <span className="font-mono font-semibold text-navy-500">{job.targetUrl}</span>
        </p>
      </Dialog>
    </div>
  );
};
