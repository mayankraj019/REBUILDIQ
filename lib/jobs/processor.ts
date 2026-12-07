import crypto from 'node:crypto';
import type {
  JobOrchestrationRepository,
  RecordPageEvidenceInput,
  SaveAnalysisAndBlueprintInput,
} from '@/lib/db/types';
import type { ViewportPreset } from '@/lib/analysis/types';
import { normalizeDomainFromUrl, normalizePageUrl, sha256Hex } from '@/lib/db/state-machine';
import { logger } from '@/lib/logger';
import {
  classifyAndFilterCandidateLinks,
  type DynamicNavigationSignals,
  type ExtractedLinkCandidate,
} from '@/lib/inspection/discovery';
import {
  buildDiscoveryCoverageReport,
  type DiscoveryCoverageSummary,
  type RouteInventoryEntry,
} from '@/lib/inspection/layout-analyzer';
import {
  CategorizedJobError,
  JobCancelledError,
  JobTimeoutError,
  StaleWorkerLeaseError,
  classifyJobError,
} from './errors';
import { orchestrationMetrics } from './metrics';
import { calculateTotalWorkUnits, defaultStageLabelForStatus } from './progress';
import { getResourceLimitsFromEnv, type JobResourceLimits } from './quotas';
import { validatePublicTargetUrl, type DnsLookupFn, type SsrfValidationOptions } from './ssrf';

const log = logger.forContext('JobProcessor');

export interface ExecutionContext {
  jobId: string;
  userId: string;
  workerId: string;
  targetUrl: string;
  normalizedDomain: string;
  crawlDepth: number;
  maxPages: number;
  viewports: ViewportPreset[];
  attemptCount: number;
  maxAttempts: number;
  signal: AbortSignal;
  pageTimeoutMs: number;
  onViewportCaptured?: (viewport: ViewportPreset, index: number, total: number) => Promise<void>;
}

export interface InspectedPageArtifact {
  evidence: RecordPageEvidenceInput;
  discoveredLinks?: string[];
  linkCandidates?: ExtractedLinkCandidate[];
  dynamicSignals?: DynamicNavigationSignals;
  blockedEgressAttempts?: Array<{ url: string; code: string; reason: string }>;
  httpStatus?: number;
}

export interface JobExecutionBackend {
  validateTarget(ctx: ExecutionContext): Promise<void>;
  inspectPage(
    ctx: ExecutionContext,
    pageUrl: string,
    depth: number,
    isEntryPage: boolean
  ): Promise<InspectedPageArtifact>;
  synthesizeBlueprint(
    ctx: ExecutionContext,
    collectedEvidence: RecordPageEvidenceInput[],
    discoveryReport?: DiscoveryCoverageSummary
  ): Promise<SaveAnalysisAndBlueprintInput>;
  getSsrfValidationOptions?: () => SsrfValidationOptions | undefined;
}

const VIEWPORT_DIMENSIONS: Record<ViewportPreset, { width: number; height: number; dbType: 'DESKTOP' | 'TABLET' | 'MOBILE' }> = {
  desktop: { width: 1280, height: 800, dbType: 'DESKTOP' },
  tablet: { width: 768, height: 1024, dbType: 'TABLET' },
  mobile: { width: 375, height: 812, dbType: 'MOBILE' },
};

function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return;
  const reason = signal.reason;
  if (reason instanceof Error) {
    throw reason;
  }
  throw new JobCancelledError('Analysis execution aborted');
}

async function runWithStageTimeout<T>(
  operation: (stageSignal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  timeoutCode: string,
  parentSignal: AbortSignal
): Promise<T> {
  throwIfAborted(parentSignal);

  const stageController = new AbortController();
  const onParentAbort = () => {
    stageController.abort(parentSignal.reason);
  };
  parentSignal.addEventListener('abort', onParentAbort, { once: true });

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(stageController.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const err = new JobTimeoutError(
            `Stage timed out after ${timeoutMs}ms (${timeoutCode})`,
            timeoutCode
          );
          stageController.abort(err);
          reject(err);
        }, Math.max(10, timeoutMs));
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    parentSignal.removeEventListener('abort', onParentAbort);
  }
}

/**
 * Default safe inspection backend: validates SSRF DNS targets, builds deterministic
 * structural page evidence + object-storage screenshot keys, and synthesizes blueprint
 * & 4-phase implementation prompts without requiring external Playwright binaries.
 */
export class DefaultAnalysisBackend implements JobExecutionBackend {
  constructor(private readonly options: { dnsLookup?: DnsLookupFn; resolveDns?: boolean } = {}) {}

  async validateTarget(ctx: ExecutionContext): Promise<void> {
    throwIfAborted(ctx.signal);
    await validatePublicTargetUrl(ctx.targetUrl, {
      resolveDns: this.options.resolveDns,
      dnsLookup: this.options.dnsLookup,
      timeoutMs: Math.min(3000, ctx.pageTimeoutMs),
    });
  }

  async inspectPage(
    ctx: ExecutionContext,
    pageUrl: string,
    _depth: number,
    _isEntryPage: boolean
  ): Promise<InspectedPageArtifact> {
    throwIfAborted(ctx.signal);

    const screenshots: NonNullable<RecordPageEvidenceInput['screenshots']> = [];
    for (let i = 0; i < ctx.viewports.length; i++) {
      throwIfAborted(ctx.signal);
      const vp = ctx.viewports[i];
      const spec = VIEWPORT_DIMENSIONS[vp];
      const storageKey = `${ctx.userId}/${ctx.jobId}/${crypto
        .createHash('sha1')
        .update(pageUrl)
        .digest('hex')
        .slice(0, 10)}-${vp}.png`;

      screenshots.push({
        viewportType: spec.dbType,
        width: spec.width,
        height: spec.height,
        storageKey,
        fileHash: sha256Hex(`${ctx.jobId}:${pageUrl}:${vp}`),
        fileSizeBytes: 24_576 + spec.width * 10,
        mimeType: 'image/png',
      });

      if (ctx.onViewportCaptured) {
        await ctx.onViewportCaptured(vp, i + 1, ctx.viewports.length);
      }
    }

    const parsed = new URL(pageUrl);
    const pagePath = parsed.pathname === '/' ? 'Home' : parsed.pathname;

    return {
      httpStatus: 200,
      discoveredLinks: [],
      evidence: {
        pageUrl,
        pageTitle: `${ctx.normalizedDomain} — ${pagePath}`,
        metaTags: {
          title: `${ctx.normalizedDomain} — ${pagePath}`,
          canonical: pageUrl,
          viewport: 'width=device-width, initial-scale=1',
        },
        domStructure: [
          { tag: 'header', role: 'banner', label: 'Primary Navigation', childrenCount: 4, depth: 1 },
          { tag: 'main', role: 'main', label: 'Primary Content', childrenCount: 5, depth: 1 },
          { tag: 'footer', role: 'contentinfo', label: 'Site Footer', childrenCount: 3, depth: 1 },
        ],
        computedTypography: [
          {
            role: 'Heading 1',
            fontFamily: 'Inter, system-ui, sans-serif',
            fontSize: '40px',
            fontWeight: '700',
            lineHeight: '1.15',
            sampleText: ctx.normalizedDomain,
          },
          {
            role: 'Body',
            fontFamily: 'Inter, system-ui, sans-serif',
            fontSize: '16px',
            fontWeight: '400',
            lineHeight: '1.6',
          },
        ],
        computedColors: [
          { hex: '#14213D', usage: 'Primary structural ink & navigation', frequencyPercent: 32 },
          { hex: '#F4EDE0', usage: 'Canvas surface background', frequencyPercent: 48 },
          { hex: '#FF6B5B', usage: 'Primary call-to-action accent', frequencyPercent: 8 },
        ],
        computedSpacing: [
          { token: 'container-max', value: '1200px', context: 'main > section' },
          { token: 'section-padding-y', value: '64px', context: 'vertical rhythm' },
        ],
        detectedComponents: ['HeaderNav', 'HeroSection', 'ContentGrid', 'Footer'],
        domNodeCount: 142,
        domSnapshotStorageKey: `${ctx.userId}/${ctx.jobId}/dom-snapshot-${crypto
          .createHash('sha1')
          .update(pageUrl)
          .digest('hex')
          .slice(0, 8)}.json`,
        screenshots,
      },
    };
  }

  async synthesizeBlueprint(
    ctx: ExecutionContext,
    collectedEvidence: RecordPageEvidenceInput[],
    discoveryReport?: DiscoveryCoverageSummary
  ): Promise<SaveAnalysisAndBlueprintInput> {
    throwIfAborted(ctx.signal);

    const inspectedCount = collectedEvidence.length;
    const totalScreenshots = collectedEvidence.reduce(
      (sum, ev) => sum + (ev.screenshots?.length ?? 0),
      0
    );

    return {
      provider: 'mock',
      modelName: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
      architectureSummary: `Observed ${inspectedCount} page(s) on ${ctx.normalizedDomain} across ${ctx.viewports.join(', ')} viewports. Structured layout separates sticky header navigation, semantic content sections, and responsive grid primitives.`,
      detectedPatterns: ['HeaderNav', 'ResponsiveGrid', 'SemanticLandmarks'],
      designTokenSummary: {
        primaryInk: '#14213D',
        surface: '#F4EDE0',
        accent: '#FF6B5B',
      },
      evidenceCoverage: discoveryReport ?? {
        coverageMode: 'PARTIAL_CONTROLLED',
        isExhaustive: false,
        inspectedPages: inspectedCount,
        totalScreenshots,
        viewports: ctx.viewports,
      },
      confidenceScore: 0.91,
      rawArtifactStorageKey: `${ctx.userId}/${ctx.jobId}/ai-raw-analysis.json`,
      blueprintVersion: '1.0.0',
      designSystemSpec: {
        colors: [
          { name: 'Primary Ink', hex: '#14213D', role: 'primary' },
          { name: 'Surface Cream', hex: '#F4EDE0', role: 'background' },
          { name: 'Focal Accent', hex: '#FF6B5B', role: 'accent' },
        ],
        typography: [
          { token: 'display', font: 'Inter', size: '40px', weight: '700' },
          { token: 'body', font: 'Inter', size: '16px', weight: '400' },
        ],
        spacingScale: ['8px', '16px', '24px', '32px', '64px'],
        radii: ['6px', '8px', '12px'],
      },
      componentArchitecture: [
        {
          name: 'SiteHeader',
          purpose: 'Top navigation bar and responsive menu trigger',
          observedSource: '<header role="banner">',
          props: ['links', 'ctaLabel'],
        },
        {
          name: 'MainContentSections',
          purpose: 'Primary page layout regions derived from observed DOM landmarks',
          observedSource: '<main role="main">',
          props: ['sections'],
        },
      ],
      stateInteractions: [
        {
          component: 'SiteHeader',
          trigger: 'Mobile menu toggle click',
          expectedState: 'Opens accessible navigation drawer',
          accessibilityNote: 'Maintain aria-expanded and focus trapping',
        },
      ],
      recommendedStack: [
        {
          layer: 'Framework',
          choice: 'Next.js App Router + TypeScript',
          rationale: 'Clean server/client boundary matching inspected multi-viewport layout',
        },
        {
          layer: 'Styling',
          choice: 'Tailwind CSS design tokens',
          rationale: 'Direct mapping for extracted spacing, color, and typography scales',
        },
      ],
      blueprintStorageKey: `${ctx.userId}/${ctx.jobId}/blueprint-v1.json`,
      prompts: [
        {
          phaseNumber: 1,
          targetTool: 'antigravity',
          title: 'Design System & Layout Shell',
          objective: `Configure CSS variables and responsive shell for ${ctx.normalizedDomain}`,
          promptMarkdown: `# Phase 1: Design System & Shell\n\nConfigure typography and palette tokens (#14213D, #F4EDE0, #FF6B5B) for ${ctx.targetUrl}.`,
        },
        {
          phaseNumber: 2,
          targetTool: 'antigravity',
          title: 'Core Page Sections & Components',
          objective: 'Implement observed semantic landmarks and content hierarchy',
          promptMarkdown: `# Phase 2: Components\n\nImplement SiteHeader, MainContentSections, and Footer matching captured viewport screenshots.`,
        },
        {
          phaseNumber: 3,
          targetTool: 'antigravity',
          title: 'Interactive States & Accessibility',
          objective: 'Wire keyboard navigation, ARIA states, and responsive breakpoints',
          promptMarkdown: `# Phase 3: Accessibility & States\n\nVerify focus rings, landmark roles, and ${ctx.viewports.join('/')} responsive layouts.`,
        },
        {
          phaseNumber: 4,
          targetTool: 'antigravity',
          title: 'Verification & Responsive QA',
          objective: 'Validate visual parity and performance budgets',
          promptMarkdown: `# Phase 4: Verification\n\nRun automated lint, typecheck, and viewport verification tests.`,
        },
      ],
    };
  }
}

export interface ProcessorOptions {
  leaseDurationMs?: number;
  heartbeatIntervalMs?: number;
  stageTimeoutMs?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  limits?: JobResourceLimits;
}

export interface ProcessedJobOutcome {
  jobId: string;
  outcome: 'COMPLETED' | 'RETRIED' | 'FAILED' | 'CANCELLED' | 'STALE_LEASE';
  attemptCount: number;
  durationMs: number;
  deduplicated?: boolean;
  errorCode?: string;
  errorCategory?: string;
}

/**
 * Executes a claimed analysis job end-to-end with fencing checks, heartbeats,
 * real completed-work progress updates, stage/overall timeouts, cancellation handling,
 * bounded retry backoff, and idempotent completion.
 */
export class AnalysisJobProcessor {
  constructor(
    private readonly repo: JobOrchestrationRepository,
    private readonly backend: JobExecutionBackend = new DefaultAnalysisBackend(),
    private readonly options: ProcessorOptions = {}
  ) {}

  async processClaimedJob(
    rawJob: any,
    workerId: string,
    shutdownSignal?: AbortSignal
  ): Promise<ProcessedJobOutcome> {
    const startedAtMs = Date.now();
    const jobId: string = rawJob.id;
    const userId: string = rawJob.userId ?? rawJob.user_id;
    const targetUrl: string = rawJob.targetUrl ?? rawJob.target_url;
    const normalizedDomain: string = rawJob.normalizedDomain ?? rawJob.normalized_domain;
    const crawlDepth: number = rawJob.crawlDepth ?? rawJob.crawl_depth ?? 1;
    const attemptCount: number = rawJob.attemptCount ?? rawJob.attempt_count ?? 1;
    const maxAttempts: number = rawJob.maxAttempts ?? rawJob.max_attempts ?? 3;
    const limits = this.options.limits ?? getResourceLimitsFromEnv();
    const timeoutMs: number = Math.max(
      100,
      rawJob.timeoutMs ?? rawJob.timeout_ms ?? limits.defaultTimeoutMs
    );
    const leaseDurationMs = this.options.leaseDurationMs ?? 60_000;
    const heartbeatIntervalMs =
      this.options.heartbeatIntervalMs ?? Math.max(100, Math.floor(leaseDurationMs / 3));

    const rawViewports = rawJob.viewportsConfig ?? rawJob.viewports_config ?? ['desktop'];
    let viewports: ViewportPreset[] = ['desktop'];
    if (Array.isArray(rawViewports)) {
      viewports = rawViewports as ViewportPreset[];
    } else if (typeof rawViewports === 'string') {
      try {
        const parsed = JSON.parse(rawViewports);
        if (Array.isArray(parsed) && parsed.length > 0) {
          viewports = parsed as ViewportPreset[];
        }
      } catch {
        viewports = ['desktop'];
      }
    }

    const abortController = new AbortController();
    let lostLease = false;
    let cancelDetected = false;

    const onShutdownAbort = () => {
      abortController.abort(shutdownSignal?.reason ?? new Error('Worker shutdown requested'));
    };
    if (shutdownSignal) {
      if (shutdownSignal.aborted) {
        onShutdownAbort();
      } else {
        shutdownSignal.addEventListener('abort', onShutdownAbort, { once: true });
      }
    }

    const overallDeadlineTimer = setTimeout(() => {
      const err = new JobTimeoutError(
        `Analysis job exceeded overall ${timeoutMs}ms execution timeout`,
        'JOB_TIMEOUT'
      );
      abortController.abort(err);
    }, timeoutMs);

    const heartbeatTimer = setInterval(async () => {
      if (abortController.signal.aborted) return;
      try {
        const alive = await this.repo.heartbeatJob(jobId, workerId, leaseDurationMs);
        if (!alive) {
          const check = await this.repo.checkWorkerLeaseAndCancellation(jobId, workerId);
          if (check.cancelRequested) {
            cancelDetected = true;
            abortController.abort(new JobCancelledError('Job cancelled by owner'));
          } else {
            lostLease = true;
            abortController.abort(new StaleWorkerLeaseError(jobId, workerId));
          }
        }
      } catch (err) {
        log.warn('Heartbeat check warning', {
          jobId,
          workerId,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }, heartbeatIntervalMs);

    let totalUnits = calculateTotalWorkUnits(1, viewports.length);
    let completedUnits = 1; // Pre-flight queue acceptance unit

    const ctx: ExecutionContext = {
      jobId,
      userId,
      workerId,
      targetUrl,
      normalizedDomain,
      crawlDepth,
      maxPages: crawlDepth === 1 ? 1 : limits.maxPagesPerJob,
      viewports,
      attemptCount,
      maxAttempts,
      signal: abortController.signal,
      pageTimeoutMs: this.options.stageTimeoutMs ?? limits.pageTimeoutMs,
    };

    try {
      const preflightStatus = await this.repo.checkWorkerLeaseAndCancellation(jobId, workerId);
      if (preflightStatus.cancelRequested) {
        throw new JobCancelledError('Job cancelled before inspection started');
      }
      if (!preflightStatus.alive) {
        throw new StaleWorkerLeaseError(jobId, workerId);
      }

      // Stage 1: Deep SSRF validation & entry page inspection
      await this.repo.updateWorkerProgress(jobId, workerId, {
        completedUnits,
        totalUnits,
        stageLabel: 'Validating destination network policy & loading entry page',
        status: 'INSPECTING',
      });

      await runWithStageTimeout(
        (stageSignal) => this.backend.validateTarget({ ...ctx, signal: stageSignal }),
        Math.min(5000, ctx.pageTimeoutMs),
        'DNS_TIMEOUT',
        abortController.signal
      );

      const ssrfOptions = this.backend.getSsrfValidationOptions?.();
      const jobDeadlineMs = startedAtMs + timeoutMs;
      const minSynthesisReserveMs = Math.min(2_500, Math.floor(timeoutMs * 0.15));

      const entryNormalized = normalizePageUrl(targetUrl);
      const pageQueue: Array<{
        url: string;
        normalizedUrl: string;
        depth: number;
        isEntry: boolean;
        inHeaderOrNav?: boolean;
        discoveredFrom?: string | null;
      }> = [
        {
          url: targetUrl,
          normalizedUrl: entryNormalized,
          depth: 0,
          isEntry: true,
          inHeaderOrNav: true,
          discoveredFrom: null,
        },
      ];

      const visitedRequestUrls = new Set<string>();
      const visitedFinalUrls = new Set<string>();
      const knownCanonicalUrls = new Set<string>([entryNormalized]);
      const collectedEvidence: RecordPageEvidenceInput[] = [];
      const routeInventory: RouteInventoryEntry[] = [];
      const limitsHit = new Set<string>();
      const aggregatedDynamicSignals: DynamicNavigationSignals = {
        hasClientSideRouting: false,
        frameworkHint: null,
        interactiveNavButtonCount: 0,
        hashRouteCount: 0,
      };
      let duplicateLinksCollapsedCount = 0;
      let externalLinksIgnoredCount = 0;
      let securityBlockedCount = 0;

      const MAX_PERSISTED_SKIP_RECORDS = 30;
      let persistedSkipCount = 0;

      // Transition to EXTRACTING_EVIDENCE
      await this.repo.transitionWorkerStage(jobId, workerId, 'EXTRACTING_EVIDENCE', {
        progressCompletedUnits: completedUnits,
        progressTotalUnits: totalUnits,
        currentStageLabel: defaultStageLabelForStatus('EXTRACTING_EVIDENCE'),
        message: `Target network policy verified; inspecting up to ${ctx.maxPages} page(s) at max depth ${crawlDepth}`,
      });

      while (pageQueue.length > 0 && visitedRequestUrls.size < ctx.maxPages) {
        throwIfAborted(abortController.signal);
        const current = pageQueue.shift()!;
        if (visitedRequestUrls.has(current.normalizedUrl)) {
          duplicateLinksCollapsedCount += 1;
          continue;
        }

        // Enforce remaining job time budget before navigating secondary discovered routes
        const remainingJobMs = jobDeadlineMs - Date.now();
        if (!current.isEntry && remainingJobMs <= minSynthesisReserveMs) {
          limitsHit.add('TIME_BUDGET_REACHED');
          const unvisitedBudgetPages = [current, ...pageQueue];
          for (const skippedPage of unvisitedBudgetPages) {
            if (persistedSkipCount < MAX_PERSISTED_SKIP_RECORDS) {
              await this.repo.upsertDiscoveredPage(jobId, userId, {
                url: skippedPage.url,
                depth: skippedPage.depth,
                isEntryPage: false,
                errorCode: 'TIME_BUDGET_REACHED',
                status: 'SKIPPED',
              });
              persistedSkipCount += 1;
            }
            routeInventory.push({
              url: skippedPage.url,
              normalizedUrl: skippedPage.normalizedUrl,
              depth: skippedPage.depth,
              isEntryPage: false,
              classification: 'SKIPPED',
              status: 'SKIPPED',
              httpStatus: null,
              pageTitle: null,
              layoutType: null,
              metaSummary: {},
              screenshotCount: 0,
              errorCode: 'TIME_BUDGET_REACHED',
              reason: 'Skipped due to job execution time budget',
              discoveredFrom: skippedPage.discoveredFrom ?? null,
            });
          }
          pageQueue.length = 0;
          break;
        }

        visitedRequestUrls.add(current.normalizedUrl);

        const leaseState = await this.repo.checkWorkerLeaseAndCancellation(jobId, workerId);
        if (leaseState.cancelRequested) throw new JobCancelledError('Job cancelled during inspection');
        if (!leaseState.alive) throw new StaleWorkerLeaseError(jobId, workerId);

        const discovered = await this.repo.upsertDiscoveredPage(jobId, userId, {
          url: current.url,
          depth: current.depth,
          isEntryPage: current.isEntry,
          status: 'INSPECTING',
        });

        ctx.onViewportCaptured = async (vp) => {
          completedUnits += 1;
          await this.repo.updateWorkerProgress(jobId, workerId, {
            completedUnits,
            totalUnits,
            stageLabel: `Captured ${vp} screenshot for ${current.url}`,
          });
        };

        let artifact: InspectedPageArtifact;
        try {
          // Enforce destination & SSRF checks on EVERY discovered navigation before page visit
          if (!current.isEntry) {
            await runWithStageTimeout(
              (stageSignal) =>
                this.backend.validateTarget({
                  ...ctx,
                  targetUrl: current.url,
                  signal: stageSignal,
                }),
              Math.min(3000, ctx.pageTimeoutMs),
              'DNS_TIMEOUT',
              abortController.signal
            );
          }

          const effectivePageTimeout = current.isEntry
            ? ctx.pageTimeoutMs
            : Math.max(500, Math.min(ctx.pageTimeoutMs, jobDeadlineMs - Date.now() - minSynthesisReserveMs));

          artifact = await runWithStageTimeout(
            (stageSignal) =>
              this.backend.inspectPage(
                { ...ctx, signal: stageSignal },
                current.url,
                current.depth,
                current.isEntry
              ),
            effectivePageTimeout,
            'PAGE_NAVIGATION_TIMEOUT',
            abortController.signal
          );
        } catch (pageErr) {
          const errCode = (pageErr as { code?: string })?.code;
          const isSecurityOrControlAbort =
            pageErr instanceof JobCancelledError ||
            pageErr instanceof StaleWorkerLeaseError ||
            errCode === 'SSRF_VIOLATION' ||
            errCode === 'SSRF_REDIRECT_BLOCKED';

          const classifiedPageErr = classifyJobError(pageErr);
          const httpErrStatus = (pageErr as { statusCode?: number })?.statusCode ?? null;

          if (!current.isEntry || isSecurityOrControlAbort) {
            await this.repo.upsertDiscoveredPage(jobId, userId, {
              url: current.url,
              depth: current.depth,
              isEntryPage: current.isEntry,
              httpStatus: httpErrStatus,
              errorCode: classifiedPageErr.code,
              status: 'FAILED',
            });
          }

          if (errCode === 'SSRF_VIOLATION' || errCode === 'SSRF_REDIRECT_BLOCKED') {
            securityBlockedCount += 1;
            limitsHit.add('SECURITY_POLICY_ABORT');
          }

          if (!current.isEntry && !isSecurityOrControlAbort) {
            routeInventory.push({
              url: current.url,
              normalizedUrl: current.normalizedUrl,
              discoveredPageId: discovered.id,
              depth: current.depth,
              isEntryPage: false,
              classification: 'FAILED',
              status: 'FAILED',
              httpStatus: httpErrStatus,
              pageTitle: null,
              layoutType: null,
              metaSummary: {},
              screenshotCount: 0,
              errorCode: classifiedPageErr.code,
              reason: classifiedPageErr.message,
              discoveredFrom: current.discoveredFrom ?? null,
            });
            completedUnits += 1;
            continue;
          }
          throw pageErr;
        }

        if (artifact.blockedEgressAttempts && artifact.blockedEgressAttempts.length > 0) {
          securityBlockedCount += artifact.blockedEgressAttempts.length;
        }

        const landedUrl = artifact.evidence.pageUrl || current.url;
        const landedNormalized = normalizePageUrl(landedUrl);
        const landedDomain = normalizeDomainFromUrl(landedNormalized);

        // Guard secondary discovered links from escaping authorized domain via cross-origin redirects
        if (!current.isEntry && landedDomain !== ctx.normalizedDomain) {
          externalLinksIgnoredCount += 1;
          await this.repo.upsertDiscoveredPage(jobId, userId, {
            url: current.url,
            depth: current.depth,
            isEntryPage: false,
            httpStatus: artifact.httpStatus ?? 302,
            errorCode: 'EXTERNAL_REDIRECT_SKIPPED',
            status: 'SKIPPED',
          });
          routeInventory.push({
            url: current.url,
            normalizedUrl: current.normalizedUrl,
            finalUrl: landedNormalized,
            discoveredPageId: discovered.id,
            depth: current.depth,
            isEntryPage: false,
            classification: 'EXTERNAL',
            status: 'SKIPPED',
            httpStatus: artifact.httpStatus ?? 302,
            pageTitle: null,
            layoutType: null,
            metaSummary: {},
            screenshotCount: 0,
            errorCode: 'EXTERNAL_REDIRECT_SKIPPED',
            reason: `Redirected off target domain to ${landedDomain}`,
            discoveredFrom: current.discoveredFrom ?? null,
          });
          completedUnits += 1;
          continue;
        }

        // Deduplicate post-redirect routes (e.g. /old-pricing -> /pricing already captured)
        if (!current.isEntry && visitedFinalUrls.has(landedNormalized)) {
          duplicateLinksCollapsedCount += 1;
          await this.repo.upsertDiscoveredPage(jobId, userId, {
            url: current.url,
            depth: current.depth,
            isEntryPage: false,
            httpStatus: artifact.httpStatus ?? 200,
            errorCode: 'DUPLICATE_REDIRECT_TARGET',
            status: 'SKIPPED',
          });
          routeInventory.push({
            url: current.url,
            normalizedUrl: current.normalizedUrl,
            finalUrl: landedNormalized,
            discoveredPageId: discovered.id,
            depth: current.depth,
            isEntryPage: false,
            classification: 'SKIPPED',
            status: 'SKIPPED',
            httpStatus: artifact.httpStatus ?? 200,
            pageTitle: artifact.evidence.pageTitle,
            layoutType: null,
            metaSummary: {},
            screenshotCount: 0,
            errorCode: 'DUPLICATE_REDIRECT_TARGET',
            reason: `Canonical redirect target already inspected: ${landedNormalized}`,
            discoveredFrom: current.discoveredFrom ?? null,
          });
          completedUnits += 1;
          continue;
        }

        visitedFinalUrls.add(landedNormalized);
        knownCanonicalUrls.add(landedNormalized);

        const persistedEvidence = await this.repo.recordPageEvidenceAndScreenshots(jobId, userId, {
          ...artifact.evidence,
          pageUrl: landedNormalized,
          discoveredPageId: discovered.id,
          eventIdempotencyKey: `evidence:${attemptCount}:${visitedRequestUrls.size}`,
        });
        collectedEvidence.push({ ...artifact.evidence, pageUrl: landedNormalized });

        await this.repo.upsertDiscoveredPage(jobId, userId, {
          url: current.url,
          depth: current.depth,
          isEntryPage: current.isEntry,
          httpStatus: artifact.httpStatus ?? 200,
          status: 'COMPLETED',
        });

        const safeMetaSummary: Record<string, string> = {};
        for (const [k, v] of Object.entries(artifact.evidence.metaTags ?? {})) {
          if (typeof v === 'string') safeMetaSummary[k] = v;
        }

        routeInventory.push({
          url: current.url,
          normalizedUrl: current.normalizedUrl,
          finalUrl: landedNormalized,
          discoveredPageId: discovered.id,
          depth: current.depth,
          isEntryPage: current.isEntry,
          classification: current.isEntry
            ? 'ENTRY'
            : current.inHeaderOrNav
            ? 'NAVIGATION'
            : 'CONTENT',
          status: 'COMPLETED',
          httpStatus: artifact.httpStatus ?? 200,
          pageTitle: artifact.evidence.pageTitle,
          layoutType: null,
          metaSummary: safeMetaSummary,
          screenshotCount: artifact.evidence.screenshots?.length ?? 0,
          discoveredFrom: current.discoveredFrom ?? null,
        });

        completedUnits += 1;

        if (artifact.dynamicSignals?.hasClientSideRouting) {
          aggregatedDynamicSignals.hasClientSideRouting = true;
          aggregatedDynamicSignals.frameworkHint =
            aggregatedDynamicSignals.frameworkHint ?? artifact.dynamicSignals.frameworkHint;
          aggregatedDynamicSignals.interactiveNavButtonCount +=
            artifact.dynamicSignals.interactiveNavButtonCount;
          aggregatedDynamicSignals.hashRouteCount += artifact.dynamicSignals.hashRouteCount;
        }

        // Classify and queue relevant links while enforcing depth, page-count, and SSRF controls
        const rawCandidates: ExtractedLinkCandidate[] =
          artifact.linkCandidates ??
          (artifact.discoveredLinks ?? []).map((href) => ({ href }));

        if (rawCandidates.length > 0) {
          const classifiedLinks = classifyAndFilterCandidateLinks({
            sourceUrl: landedNormalized,
            sourceDepth: current.depth,
            rootNormalizedDomain: ctx.normalizedDomain,
            candidates: rawCandidates,
            alreadyKnownUrls: knownCanonicalUrls,
            ssrfOptions,
          });

          duplicateLinksCollapsedCount += classifiedLinks.duplicateCollapsedCount;
          externalLinksIgnoredCount += classifiedLinks.externalLinksCount;
          securityBlockedCount += classifiedLinks.securityBlockedCount;

          for (const skippedItem of classifiedLinks.skipped) {
            if (skippedItem.normalizedUrl) {
              knownCanonicalUrls.add(skippedItem.normalizedUrl);
              if (persistedSkipCount < MAX_PERSISTED_SKIP_RECORDS) {
                await this.repo.upsertDiscoveredPage(jobId, userId, {
                  url: skippedItem.url,
                  depth: skippedItem.depth,
                  isEntryPage: false,
                  errorCode: skippedItem.reason,
                  status: 'SKIPPED',
                });
                persistedSkipCount += 1;
              }
            }
            if (routeInventory.length < 100) {
              routeInventory.push({
                url: skippedItem.url,
                normalizedUrl: skippedItem.normalizedUrl ?? skippedItem.url,
                depth: skippedItem.depth,
                isEntryPage: false,
                classification: skippedItem.classification,
                status: 'SKIPPED',
                httpStatus: null,
                pageTitle: null,
                layoutType: null,
                metaSummary: {},
                screenshotCount: 0,
                errorCode: skippedItem.reason,
                reason: `Excluded route (${skippedItem.reason})`,
                discoveredFrom: skippedItem.discoveredFrom,
              });
            }
          }

          if (classifiedLinks.accepted.length > 0) {
            if (current.depth + 1 >= crawlDepth) {
              limitsHit.add('MAX_DEPTH_REACHED');
              for (const overDepth of classifiedLinks.accepted) {
                knownCanonicalUrls.add(overDepth.normalizedUrl);
                if (persistedSkipCount < MAX_PERSISTED_SKIP_RECORDS) {
                  await this.repo.upsertDiscoveredPage(jobId, userId, {
                    url: overDepth.url,
                    depth: overDepth.depth,
                    isEntryPage: false,
                    errorCode: 'MAX_DEPTH_REACHED',
                    status: 'SKIPPED',
                  });
                  persistedSkipCount += 1;
                }
                if (routeInventory.length < 100) {
                  routeInventory.push({
                    url: overDepth.url,
                    normalizedUrl: overDepth.normalizedUrl,
                    depth: overDepth.depth,
                    isEntryPage: false,
                    classification: 'SKIPPED',
                    status: 'SKIPPED',
                    httpStatus: null,
                    pageTitle: overDepth.label || null,
                    layoutType: null,
                    metaSummary: {},
                    screenshotCount: 0,
                    errorCode: 'MAX_DEPTH_REACHED',
                    reason: `Skipped because depth ${overDepth.depth} exceeds crawlDepth=${crawlDepth}`,
                    discoveredFrom: overDepth.discoveredFrom,
                  });
                }
              }
            } else {
              for (const nextCandidate of classifiedLinks.accepted) {
                if (visitedRequestUrls.size + pageQueue.length < ctx.maxPages) {
                  knownCanonicalUrls.add(nextCandidate.normalizedUrl);
                  pageQueue.push({
                    url: nextCandidate.url,
                    normalizedUrl: nextCandidate.normalizedUrl,
                    depth: nextCandidate.depth,
                    isEntry: false,
                    inHeaderOrNav: nextCandidate.inHeaderOrNav,
                    discoveredFrom: nextCandidate.discoveredFrom,
                  });
                  await this.repo.upsertDiscoveredPage(jobId, userId, {
                    url: nextCandidate.url,
                    depth: nextCandidate.depth,
                    isEntryPage: false,
                    status: 'DISCOVERED',
                  });
                } else {
                  limitsHit.add('MAX_PAGES_REACHED');
                  knownCanonicalUrls.add(nextCandidate.normalizedUrl);
                  if (persistedSkipCount < MAX_PERSISTED_SKIP_RECORDS) {
                    await this.repo.upsertDiscoveredPage(jobId, userId, {
                      url: nextCandidate.url,
                      depth: nextCandidate.depth,
                      isEntryPage: false,
                      errorCode: 'MAX_PAGES_REACHED',
                      status: 'SKIPPED',
                    });
                    persistedSkipCount += 1;
                  }
                  if (routeInventory.length < 100) {
                    routeInventory.push({
                      url: nextCandidate.url,
                      normalizedUrl: nextCandidate.normalizedUrl,
                      depth: nextCandidate.depth,
                      isEntryPage: false,
                      classification: 'SKIPPED',
                      status: 'SKIPPED',
                      httpStatus: null,
                      pageTitle: nextCandidate.label || null,
                      layoutType: null,
                      metaSummary: {},
                      screenshotCount: 0,
                      errorCode: 'MAX_PAGES_REACHED',
                      reason: `Skipped after reaching maxPages=${ctx.maxPages} cap`,
                      discoveredFrom: nextCandidate.discoveredFrom,
                    });
                  }
                }
              }
            }
          }
        }

        // Handle queue exhaustion if maxPages cap already reached while items remained
        if (visitedRequestUrls.size >= ctx.maxPages && pageQueue.length > 0) {
          limitsHit.add('MAX_PAGES_REACHED');
          while (pageQueue.length > 0) {
            const overflow = pageQueue.shift()!;
            if (persistedSkipCount < MAX_PERSISTED_SKIP_RECORDS) {
              await this.repo.upsertDiscoveredPage(jobId, userId, {
                url: overflow.url,
                depth: overflow.depth,
                isEntryPage: false,
                errorCode: 'MAX_PAGES_REACHED',
                status: 'SKIPPED',
              });
              persistedSkipCount += 1;
            }
            if (routeInventory.length < 100) {
              routeInventory.push({
                url: overflow.url,
                normalizedUrl: overflow.normalizedUrl,
                depth: overflow.depth,
                isEntryPage: false,
                classification: 'SKIPPED',
                status: 'SKIPPED',
                httpStatus: null,
                pageTitle: null,
                layoutType: null,
                metaSummary: {},
                screenshotCount: 0,
                errorCode: 'MAX_PAGES_REACHED',
                reason: `Skipped after reaching maxPages=${ctx.maxPages} cap`,
                discoveredFrom: overflow.discoveredFrom ?? null,
              });
            }
          }
        }

        const expectedPages = Math.max(1, visitedRequestUrls.size + pageQueue.length);
        totalUnits = calculateTotalWorkUnits(expectedPages, viewports.length);
        await this.repo.updateWorkerProgress(jobId, workerId, {
          completedUnits,
          totalUnits,
          stageLabel: `Extracted DOM & style evidence from ${visitedRequestUrls.size}/${expectedPages} page(s)`,
        });
        void persistedEvidence;
      }

      const discoveryReport = buildDiscoveryCoverageReport({
        entryUrl: targetUrl,
        crawlDepthLimit: crawlDepth,
        maxPagesLimit: ctx.maxPages,
        collectedEvidence,
        routeInventory,
        duplicateLinksCollapsedCount,
        externalLinksIgnoredCount,
        securityBlockedCount,
        dynamicSignals: aggregatedDynamicSignals,
        limitsHit,
      });

      // Stage 3: AI Architecture Analysis
      throwIfAborted(abortController.signal);
      await this.repo.transitionWorkerStage(jobId, workerId, 'ANALYZING_AI', {
        progressCompletedUnits: completedUnits,
        progressTotalUnits: totalUnits,
        currentStageLabel: `Synthesizing architecture from ${collectedEvidence.length} inspected page(s)`,
        message: `Starting AI synthesis across ${collectedEvidence.length} inspected page(s)`,
      });

      const blueprintSpec = await runWithStageTimeout(
        (stageSignal) =>
          this.backend.synthesizeBlueprint(
            { ...ctx, signal: stageSignal },
            collectedEvidence,
            discoveryReport
          ),
        this.options.stageTimeoutMs ?? 45_000,
        'AI_TIMEOUT',
        abortController.signal
      );

      completedUnits += 1;

      // Stage 4: Blueprint Generation & Idempotent Completion
      throwIfAborted(abortController.signal);
      await this.repo.transitionWorkerStage(jobId, workerId, 'GENERATING_BLUEPRINT', {
        progressCompletedUnits: completedUnits,
        progressTotalUnits: totalUnits,
        currentStageLabel: 'Persisting blueprint & implementation prompts',
      });

      const durationMs = Math.max(1, Date.now() - startedAtMs);
      const completion = await this.repo.completeJobIdempotently(jobId, userId, workerId, {
        ...blueprintSpec,
        durationMs,
      });

      orchestrationMetrics.increment('jobsCompleted');
      if (completion.deduplicated) {
        orchestrationMetrics.increment('jobsIdempotentCompletions');
      }
      orchestrationMetrics.recordExecutionDuration(durationMs);

      log.info('Completed background analysis job', {
        jobId,
        workerId,
        attemptCount,
        durationMs,
        deduplicated: completion.deduplicated,
      });

      return {
        jobId,
        outcome: 'COMPLETED',
        attemptCount,
        durationMs,
        deduplicated: completion.deduplicated,
      };
    } catch (error) {
      const durationMs = Math.max(1, Date.now() - startedAtMs);

      if (cancelDetected || error instanceof JobCancelledError) {
        orchestrationMetrics.increment('jobsCancelled');
        log.info('Stopped worker execution due to job cancellation', {
          jobId,
          workerId,
          attemptCount,
          durationMs,
        });
        return {
          jobId,
          outcome: 'CANCELLED',
          attemptCount,
          durationMs,
        };
      }

      if (lostLease || error instanceof StaleWorkerLeaseError) {
        orchestrationMetrics.increment('staleLeasesRejected');
        log.warn('Aborted execution after losing worker lease ownership', {
          jobId,
          workerId,
          attemptCount,
          durationMs,
        });
        return {
          jobId,
          outcome: 'STALE_LEASE',
          attemptCount,
          durationMs,
        };
      }

      const classified = classifyJobError(error);
      if (classified.category === 'CANCELLED') {
        orchestrationMetrics.increment('jobsCancelled');
        return {
          jobId,
          outcome: 'CANCELLED',
          attemptCount,
          durationMs,
        };
      }

      if (classified.category === 'TIMEOUT') {
        orchestrationMetrics.increment('jobsTimedOut');
      }

      const resolution = await this.repo.recordFailureAndScheduleRetryOrFail(
        jobId,
        workerId,
        classified,
        {
          durationMs,
          baseDelayMs: this.options.retryBaseDelayMs ?? 2000,
          maxDelayMs: this.options.retryMaxDelayMs ?? 60_000,
        }
      );

      if (resolution.action === 'RETRIED') {
        orchestrationMetrics.increment('jobsRetried');
        log.warn('Job failed with retryable error; scheduled bounded backoff retry', {
          jobId,
          workerId,
          attemptCount,
          errorCategory: classified.category,
          errorCode: classified.code,
          retryDelayMs: resolution.retryDelayMs,
        });
        return {
          jobId,
          outcome: 'RETRIED',
          attemptCount,
          durationMs,
          errorCode: classified.code,
          errorCategory: classified.category,
        };
      }

      if (resolution.action === 'CANCELLED') {
        orchestrationMetrics.increment('jobsCancelled');
        return {
          jobId,
          outcome: 'CANCELLED',
          attemptCount,
          durationMs,
        };
      }

      if (resolution.action === 'STALE_LEASE') {
        orchestrationMetrics.increment('staleLeasesRejected');
        return {
          jobId,
          outcome: 'STALE_LEASE',
          attemptCount,
          durationMs,
        };
      }

      if (classified.category === 'PERMANENT') {
        orchestrationMetrics.increment('jobsFailedPermanent');
      } else if (classified.category === 'INTERNAL') {
        orchestrationMetrics.increment('jobsFailedInternal');
      } else {
        orchestrationMetrics.increment('jobsFailedTransient');
      }

      log.error('Job reached terminal FAILED state', error, {
        jobId,
        workerId,
        attemptCount,
        errorCategory: classified.category,
        errorCode: classified.code,
        durationMs,
      });

      return {
        jobId,
        outcome: 'FAILED',
        attemptCount,
        durationMs,
        errorCode: classified.code,
        errorCategory: classified.category,
      };
    } finally {
      clearTimeout(overallDeadlineTimer);
      clearInterval(heartbeatTimer);
      if (shutdownSignal) {
        shutdownSignal.removeEventListener('abort', onShutdownAbort);
      }
    }
  }
}
