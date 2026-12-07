import type { ViewportPreset } from '@/lib/analysis/types';
import type { JobOrchestrationRepository, JobStatusSnapshot } from '@/lib/db/types';
import { logger } from '@/lib/logger';
import { classifyJobError } from './errors';
import { orchestrationMetrics, type OrchestrationMetricsSnapshot } from './metrics';
import { calculateTotalWorkUnits } from './progress';
import type { JobQueueAdapter } from './queue';
import {
  assertWithinUserQuotas,
  clampJobResourceLimits,
  getQuotaPolicyFromEnv,
  getResourceLimitsFromEnv,
  type JobResourceLimits,
  type UserQuotaPolicy,
} from './quotas';
import { validatePublicTargetUrl, type SsrfValidationOptions } from './ssrf';

const log = logger.forContext('JobOrchestrator');

export interface SubmitAnalysisJobParams {
  userId: string;
  targetUrl: string;
  crawlDepth?: number;
  viewports?: ViewportPreset[];
  idempotencyKey?: string | null;
  timeoutMs?: number;
}

export interface SubmitAnalysisJobResult {
  job: any;
  deduplicated: boolean;
  pollAfterMs: number;
}

export interface OrchestratorOptions {
  quotaPolicy?: UserQuotaPolicy;
  limits?: JobResourceLimits;
  ssrfOptions?: SsrfValidationOptions;
  defaultMaxAttempts?: number;
}

function getRecommendedPollIntervalMs(status: string): number {
  switch (status) {
    case 'COMPLETED':
    case 'FAILED':
    case 'CANCELLED':
      return 0;
    case 'INSPECTING':
    case 'EXTRACTING_EVIDENCE':
    case 'ANALYZING_AI':
    case 'GENERATING_BLUEPRINT':
      return 1500;
    default:
      return 2500;
  }
}

/**
 * Coordinates non-blocking job submission, quota enforcement, SSRF preflight validation,
 * queue dispatch, status snapshots, cancellation, and operational metrics.
 */
export class JobOrchestrator {
  constructor(
    private readonly repo: JobOrchestrationRepository,
    private readonly queue: JobQueueAdapter,
    private readonly options: OrchestratorOptions = {}
  ) {}

  async submitJob(params: SubmitAnalysisJobParams): Promise<SubmitAnalysisJobResult> {
    const limits = this.options.limits ?? getResourceLimitsFromEnv();
    const quotaPolicy = this.options.quotaPolicy ?? getQuotaPolicyFromEnv();
    const clamped = clampJobResourceLimits(
      {
        crawlDepth: params.crawlDepth,
        viewports: params.viewports,
        timeoutMs: params.timeoutMs,
      },
      limits
    );

    // 1. Pre-flight SSRF & public target validation before consuming queue slots
    try {
      await validatePublicTargetUrl(params.targetUrl, this.options.ssrfOptions);
    } catch (err) {
      const classified = classifyJobError(err);
      log.warn('Rejected job submission during pre-flight validation', {
        userId: params.userId,
        errorCode: classified.code,
        errorCategory: classified.category,
      });
      throw err;
    }

    // 2. Check idempotency key BEFORE charging quota so safe client retries succeed
    if (params.idempotencyKey) {
      const existing = await this.repo.findJobByIdempotencyKey(
        params.userId,
        params.idempotencyKey
      );
      if (existing) {
        orchestrationMetrics.increment('jobsDeduplicated');
        return {
          job: existing,
          deduplicated: true,
          pollAfterMs: getRecommendedPollIntervalMs(existing.status),
        };
      }
    }

    const usage = await this.repo.getUserQuotaUsage(params.userId);
    try {
      assertWithinUserQuotas(usage, quotaPolicy);
    } catch (err) {
      orchestrationMetrics.increment('jobsQuotaRejected');
      throw err;
    }

    const totalUnits = calculateTotalWorkUnits(1, clamped.viewports.length);
    const maxAttempts =
      this.options.defaultMaxAttempts ??
      Number.parseInt(process.env.JOB_DEFAULT_MAX_ATTEMPTS || '3', 10);

    // 3. Create durable job record cleanly
    const created = await this.repo.createJob({
      userId: params.userId,
      targetUrl: params.targetUrl,
      crawlDepth: clamped.crawlDepth,
      viewports: clamped.viewports,
      idempotencyKey: params.idempotencyKey ?? null,
      initialStatus: 'PENDING',
      maxAttempts: Number.isFinite(maxAttempts) ? maxAttempts : 3,
      timeoutMs: clamped.timeoutMs,
      initialTotalUnits: totalUnits,
      initialCompletedUnits: 0,
    });

    if (created.deduplicated) {
      orchestrationMetrics.increment('jobsDeduplicated');
      return {
        job: created.job,
        deduplicated: true,
        pollAfterMs: getRecommendedPollIntervalMs(created.job.status),
      };
    }

    let queuedJob = created.job;
    if (queuedJob.status === 'PENDING') {
      await this.repo.transitionJobStatus(queuedJob.id, params.userId, 'VALIDATING', {
        progressCompletedUnits: 0,
        progressTotalUnits: totalUnits,
        currentStageLabel: 'Pre-flight URL & SSRF check passed',
        message: 'Validated target URL and resource quotas',
      });
      queuedJob = await this.repo.transitionJobStatus(queuedJob.id, params.userId, 'QUEUED', {
        progressCompletedUnits: 1,
        progressTotalUnits: totalUnits,
        currentStageLabel: 'Queued for background worker inspection',
        message: 'Enqueued analysis job for asynchronous worker execution',
      });
    }

    // 4. Submit to queue broker without blocking web request
    await this.queue.enqueue(queuedJob);
    orchestrationMetrics.increment('jobsSubmitted');

    log.info('Submitted analysis job to background queue', {
      jobId: queuedJob.id,
      userId: params.userId,
      crawlDepth: clamped.crawlDepth,
      viewports: clamped.viewports,
      timeoutMs: clamped.timeoutMs,
    });

    return {
      job: queuedJob,
      deduplicated: false,
      pollAfterMs: getRecommendedPollIntervalMs(queuedJob.status),
    };
  }

  async getJobStatus(
    jobId: string,
    userId: string,
    afterTimestamp?: string | null
  ): Promise<JobStatusSnapshot & { pollAfterMs: number; pollingStrategy: string }> {
    const snapshot = await this.repo.getJobStatusSnapshot(jobId, userId, afterTimestamp);
    return {
      ...snapshot,
      pollAfterMs: getRecommendedPollIntervalMs(snapshot.job.status),
      pollingStrategy: 'adaptive-http-polling',
    };
  }

  async cancelJob(jobId: string, userId: string, reason = 'Cancelled by owner') {
    const cancelled = await this.repo.cancelJob(jobId, userId, reason);
    orchestrationMetrics.increment('jobsCancelled');
    log.info('Job cancelled via orchestrator', { jobId, userId, reason });
    return cancelled;
  }

  async getOperationalMetrics(userId: string): Promise<{
    quota: {
      usage: { activeJobs: number; runningJobs: number; dailyJobs: number };
      limits: UserQuotaPolicy;
    };
    userQueueCounts: Awaited<ReturnType<JobOrchestrationRepository['getOrchestrationQueueCounts']>>;
    runtimeMetrics: OrchestrationMetricsSnapshot;
  }> {
    const limits = this.options.quotaPolicy ?? getQuotaPolicyFromEnv();
    const [usage, userQueueCounts] = await Promise.all([
      this.repo.getUserQuotaUsage(userId),
      this.repo.getOrchestrationQueueCounts(userId),
    ]);

    return {
      quota: { usage, limits },
      userQueueCounts,
      runtimeMetrics: orchestrationMetrics.snapshot(),
    };
  }
}
