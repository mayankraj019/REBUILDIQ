import { Prisma, type PrismaClient } from '@prisma/client';
import prismaSingleton from '@/lib/db/prisma';
import { NotFoundError } from '@/lib/auth/middleware';
import { ValidationError } from '@/lib/errors';
import {
  ACTIVE_RUNNING_STATUSES,
  TERMINAL_JOB_STATUSES,
  assertSafeObjectStorageKey,
  assertValidJobTransition,
  normalizeDomainFromUrl,
  normalizePageUrl,
  sha256Hex,
  type DurableJobStatus,
} from '@/lib/db/state-machine';
import {
  JobCancelledError,
  StaleWorkerLeaseError,
  computeRetryBackoffMs,
  type ClassifiedFailure,
  type FailureCategory,
} from '@/lib/jobs/errors';
import {
  buildProgressSnapshot,
  calculateTotalWorkUnits,
  computeRealProgressPercent,
  defaultStageLabelForStatus,
} from '@/lib/jobs/progress';
import type { UserQuotaUsage } from '@/lib/jobs/quotas';
import type {
  ClaimJobOptions,
  CreateAnalysisJobInput,
  DeletedJobStorageCleanup,
  FailureResolutionResult,
  HandleFailureOptions,
  HeartbeatResult,
  JobOrchestrationRepository,
  JobStatusSnapshot,
  JobStatusTransitionOptions,
  QueueDepthCounts,
  RecordExportInput,
  RecordPageEvidenceInput,
  RecoverStaleJobsOptions,
  RecoverStaleJobsSummary,
  RetentionPurgeSummary,
  SaveAnalysisAndBlueprintInput,
  UpsertDiscoveredPageInput,
  WorkerProgressUpdate,
} from '@/lib/db/types';

function collectJobStorageKeys(job: {
  pageEvidence?: Array<{
    domSnapshotStorageKey?: string | null;
    screenshots?: Array<{ storageKey: string }>;
  }>;
  analysisResult?: { rawArtifactStorageKey?: string | null } | null;
  blueprintArtifacts?: Array<{ blueprintStorageKey?: string | null }>;
  exportRecords?: Array<{ storageKey?: string | null }>;
}): string[] {
  const keys = new Set<string>();

  for (const ev of job.pageEvidence ?? []) {
    if (ev.domSnapshotStorageKey) keys.add(ev.domSnapshotStorageKey);
    for (const s of ev.screenshots ?? []) {
      if (s.storageKey) keys.add(s.storageKey);
    }
  }
  if (job.analysisResult?.rawArtifactStorageKey) {
    keys.add(job.analysisResult.rawArtifactStorageKey);
  }
  for (const bp of job.blueprintArtifacts ?? []) {
    if (bp.blueprintStorageKey) keys.add(bp.blueprintStorageKey);
  }
  for (const exp of job.exportRecords ?? []) {
    if (exp.storageKey) keys.add(exp.storageKey);
  }

  return Array.from(keys);
}

/**
 * Transactional Prisma Data-Access Repository implementing RebuildIQ's full domain model.
 * Suitable for local SQLite development, disposable DB validation suites, and standalone PostgreSQL.
 */
export class PrismaAnalysisRepository implements JobOrchestrationRepository {
  constructor(private readonly db: PrismaClient = prismaSingleton) {}

  async createJob(
    input: CreateAnalysisJobInput
  ): Promise<{ job: any; deduplicated: boolean }> {
    const normalizedDomain = normalizeDomainFromUrl(input.targetUrl);
    const normalizedEntryUrl = normalizePageUrl(input.targetUrl);
    const initialStatus = input.initialStatus ?? 'QUEUED';
    const crawlDepth = input.crawlDepth ?? 1;
    const viewports = input.viewports ?? ['desktop', 'tablet', 'mobile'];
    const retentionDays = input.retentionDays ?? 90;
    const timeoutMs = input.timeoutMs ?? 180_000;
    const totalUnits = input.initialTotalUnits ?? calculateTotalWorkUnits(1, viewports.length);
    const completedUnits =
      input.initialCompletedUnits ?? (initialStatus === 'QUEUED' ? 1 : 0);
    const progressPercent = computeRealProgressPercent(
      completedUnits,
      totalUnits,
      initialStatus
    );
    const stageLabel = input.currentStageLabel ?? defaultStageLabelForStatus(initialStatus);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + retentionDays * 24 * 60 * 60 * 1000);

    if (input.idempotencyKey) {
      const existing = await this.db.analysisJob.findUnique({
        where: {
          userId_idempotencyKey: {
            userId: input.userId,
            idempotencyKey: input.idempotencyKey,
          },
        },
        include: {
          discoveredPages: true,
          jobEvents: { orderBy: { createdAt: 'asc' } },
        },
      });
      if (existing) {
        return { job: existing, deduplicated: true };
      }
    }

    try {
      const created = await this.db.$transaction(async (tx) => {
        const job = await tx.analysisJob.create({
          data: {
            userId: input.userId,
            targetUrl: input.targetUrl,
            normalizedDomain,
            status: initialStatus,
            progressPercent,
            progressCompletedUnits: completedUnits,
            progressTotalUnits: totalUnits,
            currentStageLabel: stageLabel,
            crawlDepth,
            viewportsConfig: JSON.stringify(viewports),
            idempotencyKey: input.idempotencyKey ?? null,
            maxAttempts: input.maxAttempts ?? 3,
            timeoutMs,
            queuedAt: initialStatus === 'QUEUED' ? now : null,
            nextRunAt: initialStatus === 'QUEUED' ? now : null,
            expiresAt,
          },
        });

        await tx.discoveredPage.create({
          data: {
            jobId: job.id,
            url: input.targetUrl,
            normalizedUrl: normalizedEntryUrl,
            depth: 0,
            isEntryPage: true,
            status: 'QUEUED',
          },
        });

        await tx.jobEvent.create({
          data: {
            jobId: job.id,
            eventType: 'JOB_CREATED',
            toStatus: initialStatus,
            message: `Created analysis job for ${normalizedDomain}`,
            idempotencyKey: `job_created:${job.id}`,
            metadata: JSON.stringify({
              crawlDepth,
              viewports,
              timeoutMs,
            }),
          },
        });

        await tx.jobAuditLog.create({
          data: {
            jobId: job.id,
            stage: initialStatus,
            level: 'INFO',
            message: `Created durable analysis job for ${normalizedDomain}`,
          },
        });

        return tx.analysisJob.findUniqueOrThrow({
          where: { id: job.id },
          include: {
            discoveredPages: true,
            jobEvents: { orderBy: { createdAt: 'asc' } },
          },
        });
      });

      return { job: created, deduplicated: false };
    } catch (error) {
      if (
        input.idempotencyKey &&
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const winner = await this.db.analysisJob.findUnique({
          where: {
            userId_idempotencyKey: {
              userId: input.userId,
              idempotencyKey: input.idempotencyKey,
            },
          },
          include: {
            discoveredPages: true,
            jobEvents: { orderBy: { createdAt: 'asc' } },
          },
        });
        if (winner) {
          return { job: winner, deduplicated: true };
        }
      }
      throw error;
    }
  }

  async findJobByIdempotencyKey(userId: string, idempotencyKey: string) {
    if (!userId || !idempotencyKey) return null;
    return this.db.analysisJob.findUnique({
      where: {
        userId_idempotencyKey: { userId, idempotencyKey },
      },
      include: {
        discoveredPages: true,
        jobEvents: { orderBy: { createdAt: 'asc' } },
      },
    });
  }

  async listJobsForUser(userId: string) {
    if (!userId) return [];
    return this.db.analysisJob.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      include: {
        discoveredPages: true,
        analysisResult: true,
        blueprintArtifacts: { select: { id: true, version: true } },
      },
    });
  }

  async requireOwnedJobBundle(jobId: string, userId: string) {
    if (!jobId || !userId) {
      throw new NotFoundError('Analysis job not found');
    }

    const job = await this.db.analysisJob.findFirst({
      where: { id: jobId, userId },
      include: {
        discoveredPages: { orderBy: { depth: 'asc' } },
        pageEvidence: {
          include: { screenshots: true },
          orderBy: { extractedAt: 'asc' },
        },
        analysisResult: true,
        blueprintArtifacts: {
          include: {
            prompts: { orderBy: { phaseNumber: 'asc' } },
          },
          orderBy: { generatedAt: 'desc' },
        },
        exportRecords: { orderBy: { createdAt: 'desc' } },
        jobEvents: { orderBy: { createdAt: 'asc' } },
        jobAuditLogs: { orderBy: { timestamp: 'asc' } },
      },
    });

    if (!job) {
      throw new NotFoundError('Analysis job not found');
    }

    return job;
  }

  async transitionJobStatus(
    jobId: string,
    userId: string,
    toStatus: DurableJobStatus,
    options: JobStatusTransitionOptions = {}
  ) {
    return this.db.$transaction(async (tx) => {
      const existing = await tx.analysisJob.findFirst({
        where: { id: jobId, userId },
      });
      if (!existing) {
        throw new NotFoundError('Analysis job not found');
      }

      assertValidJobTransition(existing.status, toStatus);

      const isTerminal = TERMINAL_JOB_STATUSES.has(toStatus);
      const now = new Date();

      const updated = await tx.analysisJob.update({
        where: { id: existing.id },
        data: {
          status: toStatus,
          progressPercent:
            options.progressPercent ??
            (toStatus === 'COMPLETED' ? 100 : existing.progressPercent),
          progressCompletedUnits:
            options.progressCompletedUnits ??
            (toStatus === 'COMPLETED'
              ? Math.max(existing.progressTotalUnits, 1)
              : existing.progressCompletedUnits),
          progressTotalUnits:
            options.progressTotalUnits ?? existing.progressTotalUnits,
          currentStageLabel:
            options.currentStageLabel !== undefined
              ? options.currentStageLabel
              : defaultStageLabelForStatus(toStatus),
          errorCategory:
            options.errorCategory !== undefined
              ? options.errorCategory
              : existing.errorCategory,
          errorCode: options.errorCode !== undefined ? options.errorCode : existing.errorCode,
          errorMessage:
            options.errorMessage !== undefined ? options.errorMessage : existing.errorMessage,
          durationMs: options.durationMs !== undefined ? options.durationMs : existing.durationMs,
          completedAt: isTerminal ? existing.completedAt ?? now : existing.completedAt,
          cancelledAt:
            toStatus === 'CANCELLED' ? existing.cancelledAt ?? now : existing.cancelledAt,
          workerId: isTerminal ? null : options.workerId !== undefined ? options.workerId : existing.workerId,
          leaseExpiresAt: isTerminal ? null : existing.leaseExpiresAt,
          deadlineAt: isTerminal ? null : existing.deadlineAt,
          nextRunAt:
            isTerminal
              ? null
              : options.nextRunAt !== undefined
              ? options.nextRunAt
              : toStatus === 'QUEUED'
              ? now
              : existing.nextRunAt,
          queuedAt: toStatus === 'QUEUED' ? existing.queuedAt ?? now : existing.queuedAt,
        },
      });

      const eventType =
        toStatus === 'CANCELLED'
          ? 'JOB_CANCELLED'
          : toStatus === 'FAILED'
          ? 'JOB_FAILED'
          : 'STATUS_TRANSITION';

      const eventPayload = {
        jobId: existing.id,
        eventType,
        fromStatus: existing.status,
        toStatus,
        workerId: options.workerId ?? existing.workerId,
        attemptNumber: existing.attemptCount,
        message: options.message || `Transitioned ${existing.status} -> ${toStatus}`,
        metadata: options.metadata ? JSON.stringify(options.metadata) : null,
        idempotencyKey: options.eventIdempotencyKey ?? null,
      };

      if (options.eventIdempotencyKey) {
        await tx.jobEvent.upsert({
          where: {
            jobId_idempotencyKey: {
              jobId: existing.id,
              idempotencyKey: options.eventIdempotencyKey,
            },
          },
          create: eventPayload,
          update: {},
        });
      } else {
        await tx.jobEvent.create({ data: eventPayload });
      }

      await tx.jobAuditLog.create({
        data: {
          jobId: existing.id,
          stage: toStatus,
          level: toStatus === 'FAILED' ? 'ERROR' : toStatus === 'CANCELLED' ? 'WARN' : 'INFO',
          message: options.message || `Transitioned ${existing.status} -> ${toStatus}`,
        },
      });

      return updated;
    });
  }

  async cancelJob(jobId: string, userId: string, reason = 'Cancelled by owner') {
    return this.db.$transaction(async (tx) => {
      const existing = await tx.analysisJob.findFirst({
        where: { id: jobId, userId },
      });
      if (!existing) {
        throw new NotFoundError('Analysis job not found');
      }

      if (existing.status === 'CANCELLED') {
        return existing;
      }

      assertValidJobTransition(existing.status, 'CANCELLED');

      const now = new Date();
      const updated = await tx.analysisJob.update({
        where: { id: existing.id },
        data: {
          status: 'CANCELLED',
          cancelRequestedAt: existing.cancelRequestedAt ?? now,
          cancelledAt: now,
          cancellationReason: reason,
          completedAt: now,
          workerId: null,
          leaseExpiresAt: null,
          deadlineAt: null,
          nextRunAt: null,
          errorCategory: 'CANCELLED',
          currentStageLabel: 'Cancelled by user',
        },
      });

      await tx.jobEvent.create({
        data: {
          jobId: existing.id,
          eventType: 'JOB_CANCELLED',
          fromStatus: existing.status,
          toStatus: 'CANCELLED',
          workerId: existing.workerId,
          attemptNumber: existing.attemptCount,
          message: reason,
        },
      });

      await tx.jobAuditLog.create({
        data: {
          jobId: existing.id,
          stage: 'CANCELLED',
          level: 'WARN',
          message: reason,
        },
      });

      return updated;
    });
  }

  /**
   * Atomically claims the oldest ready QUEUED job whose attempt budget remains,
   * whose backoff window (`nextRunAt`) has elapsed, and whose owner respects concurrent limits.
   */
  async claimNextQueuedJob(
    workerId: string,
    leaseDurationMs = 180_000,
    options: ClaimJobOptions = {}
  ) {
    const now = options.now ?? new Date();
    const maxConcurrentPerUser = options.maxConcurrentPerUser;

    return this.db.$transaction(async (tx) => {
      const candidates = await tx.analysisJob.findMany({
        where: {
          status: 'QUEUED',
          workerId: null,
          cancelRequestedAt: null,
          user: { deletedAt: null },
          OR: [{ nextRunAt: null }, { nextRunAt: { lte: now } }],
        },
        orderBy: [{ createdAt: 'asc' }],
        take: 20,
      });

      let runningCountByUser: Map<string, number> | null = null;
      if (maxConcurrentPerUser !== undefined && candidates.length > 0) {
        const runningRows = await tx.analysisJob.findMany({
          where: {
            status: { in: Array.from(ACTIVE_RUNNING_STATUSES) },
            userId: { in: Array.from(new Set(candidates.map((c) => c.userId))) },
          },
          select: { userId: true },
        });
        runningCountByUser = new Map<string, number>();
        for (const r of runningRows) {
          runningCountByUser.set(r.userId, (runningCountByUser.get(r.userId) ?? 0) + 1);
        }
      }

      for (const candidate of candidates) {
        if (candidate.attemptCount >= candidate.maxAttempts) {
          continue;
        }
        if (
          maxConcurrentPerUser !== undefined &&
          runningCountByUser &&
          (runningCountByUser.get(candidate.userId) ?? 0) >= maxConcurrentPerUser
        ) {
          continue;
        }

        const leaseExpiresAt = new Date(now.getTime() + leaseDurationMs);
        const deadlineAt = new Date(now.getTime() + (candidate.timeoutMs || 180_000));

        const claimRes = await tx.analysisJob.updateMany({
          where: {
            id: candidate.id,
            status: 'QUEUED',
            workerId: null,
            cancelRequestedAt: null,
            attemptCount: candidate.attemptCount,
          },
          data: {
            status: 'INSPECTING',
            workerId,
            leaseExpiresAt,
            heartbeatAt: now,
            startedAt: candidate.startedAt ?? now,
            deadlineAt,
            nextRunAt: null,
            currentStageLabel: defaultStageLabelForStatus('INSPECTING'),
            attemptCount: candidate.attemptCount + 1,
          },
        });

        if (claimRes.count === 1) {
          const claimed = await tx.analysisJob.findUniqueOrThrow({
            where: { id: candidate.id },
          });

          await tx.jobEvent.create({
            data: {
              jobId: claimed.id,
              eventType: 'WORKER_CLAIMED',
              fromStatus: 'QUEUED',
              toStatus: 'INSPECTING',
              workerId,
              attemptNumber: claimed.attemptCount,
              message: `Worker ${workerId} claimed job (attempt ${claimed.attemptCount}/${claimed.maxAttempts})`,
            },
          });

          await tx.jobAuditLog.create({
            data: {
              jobId: claimed.id,
              stage: 'INSPECTING',
              level: 'INFO',
              message: `Worker ${workerId} started attempt ${claimed.attemptCount}/${claimed.maxAttempts}`,
            },
          });

          return claimed;
        }
      }

      return null;
    });
  }

  async heartbeatJob(jobId: string, workerId: string, extendLeaseMs = 180_000) {
    const now = new Date();
    const res = await this.db.analysisJob.updateMany({
      where: {
        id: jobId,
        workerId,
        cancelRequestedAt: null,
        status: { in: Array.from(ACTIVE_RUNNING_STATUSES) },
      },
      data: {
        heartbeatAt: now,
        leaseExpiresAt: new Date(now.getTime() + extendLeaseMs),
      },
    });
    return res.count > 0;
  }

  async checkWorkerLeaseAndCancellation(
    jobId: string,
    workerId: string
  ): Promise<HeartbeatResult> {
    const row = await this.db.analysisJob.findUnique({
      where: { id: jobId },
      select: {
        status: true,
        workerId: true,
        cancelRequestedAt: true,
      },
    });
    if (!row) {
      return { alive: false, cancelRequested: false, currentStatus: null };
    }
    if (row.status === 'CANCELLED' || row.cancelRequestedAt !== null) {
      return { alive: false, cancelRequested: true, currentStatus: row.status };
    }
    const alive =
      row.workerId === workerId &&
      ACTIVE_RUNNING_STATUSES.has(row.status as DurableJobStatus);
    return {
      alive,
      cancelRequested: false,
      currentStatus: row.status,
    };
  }

  async transitionWorkerStage(
    jobId: string,
    workerId: string,
    toStatus: DurableJobStatus,
    options: JobStatusTransitionOptions = {}
  ) {
    return this.db.$transaction(async (tx) => {
      const existing = await tx.analysisJob.findUnique({
        where: { id: jobId },
      });
      if (!existing) {
        throw new NotFoundError('Analysis job not found');
      }
      if (existing.status === 'CANCELLED' || existing.cancelRequestedAt !== null) {
        throw new JobCancelledError('Analysis job was cancelled');
      }
      if (existing.workerId !== workerId) {
        throw new StaleWorkerLeaseError(jobId, workerId);
      }

      assertValidJobTransition(existing.status, toStatus);

      const now = new Date();
      const totalUnits = options.progressTotalUnits ?? existing.progressTotalUnits;
      const completedUnits =
        options.progressCompletedUnits ?? existing.progressCompletedUnits;
      const progressPercent =
        options.progressPercent ??
        computeRealProgressPercent(completedUnits, totalUnits, toStatus);

      const updatedRes = await tx.analysisJob.updateMany({
        where: {
          id: jobId,
          workerId,
          status: existing.status,
          cancelRequestedAt: null,
        },
        data: {
          status: toStatus,
          progressCompletedUnits: completedUnits,
          progressTotalUnits: totalUnits,
          progressPercent,
          currentStageLabel:
            options.currentStageLabel ?? defaultStageLabelForStatus(toStatus),
          heartbeatAt: now,
        },
      });

      if (updatedRes.count !== 1) {
        throw new StaleWorkerLeaseError(jobId, workerId);
      }

      const updated = await tx.analysisJob.findUniqueOrThrow({ where: { id: jobId } });

      await tx.jobEvent.create({
        data: {
          jobId,
          eventType: 'STATUS_TRANSITION',
          fromStatus: existing.status,
          toStatus,
          workerId,
          attemptNumber: existing.attemptCount,
          message: options.message || `Stage ${existing.status} -> ${toStatus}`,
          metadata: options.metadata ? JSON.stringify(options.metadata) : null,
          idempotencyKey: options.eventIdempotencyKey ?? null,
        },
      });

      await tx.jobAuditLog.create({
        data: {
          jobId,
          stage: toStatus,
          level: 'INFO',
          message: options.message || defaultStageLabelForStatus(toStatus),
        },
      });

      return updated;
    });
  }

  async updateWorkerProgress(
    jobId: string,
    workerId: string,
    update: WorkerProgressUpdate
  ) {
    const existing = await this.db.analysisJob.findUnique({
      where: { id: jobId },
      select: {
        id: true,
        status: true,
        workerId: true,
        cancelRequestedAt: true,
      },
    });

    if (!existing) {
      throw new NotFoundError('Analysis job not found');
    }
    if (existing.status === 'CANCELLED' || existing.cancelRequestedAt !== null) {
      throw new JobCancelledError('Analysis job was cancelled');
    }
    if (
      existing.workerId !== workerId ||
      !ACTIVE_RUNNING_STATUSES.has(existing.status as DurableJobStatus)
    ) {
      throw new StaleWorkerLeaseError(jobId, workerId);
    }

    const totalUnits = Math.max(1, update.totalUnits);
    const completedUnits = Math.max(0, Math.min(update.completedUnits, totalUnits));
    const percent = computeRealProgressPercent(
      completedUnits,
      totalUnits,
      update.status ?? existing.status
    );

    const updatedRes = await this.db.analysisJob.updateMany({
      where: {
        id: jobId,
        workerId,
        cancelRequestedAt: null,
        status: existing.status,
      },
      data: {
        progressCompletedUnits: completedUnits,
        progressTotalUnits: totalUnits,
        progressPercent: percent,
        currentStageLabel: update.stageLabel ?? undefined,
        heartbeatAt: new Date(),
      },
    });

    if (updatedRes.count !== 1) {
      throw new StaleWorkerLeaseError(jobId, workerId);
    }

    if (update.message) {
      await this.db.jobAuditLog.create({
        data: {
          jobId,
          stage: existing.status,
          level: 'INFO',
          message: update.message,
        },
      });
    }

    return this.db.analysisJob.findUniqueOrThrow({ where: { id: jobId } });
  }

  async recordFailureAndScheduleRetryOrFail(
    jobId: string,
    workerId: string | null,
    failure: ClassifiedFailure,
    options: HandleFailureOptions = {}
  ): Promise<FailureResolutionResult> {
    const now = options.now ?? new Date();

    return this.db.$transaction(async (tx) => {
      const existing = await tx.analysisJob.findUnique({
        where: { id: jobId },
      });
      if (!existing) {
        throw new NotFoundError('Analysis job not found');
      }

      if (existing.status === 'CANCELLED' || existing.cancelRequestedAt !== null) {
        if (existing.status !== 'CANCELLED') {
          const cancelled = await tx.analysisJob.update({
            where: { id: jobId },
            data: {
              status: 'CANCELLED',
              cancelledAt: existing.cancelledAt ?? now,
              completedAt: existing.completedAt ?? now,
              workerId: null,
              leaseExpiresAt: null,
              deadlineAt: null,
              nextRunAt: null,
              errorCategory: 'CANCELLED',
            },
          });
          return { action: 'CANCELLED', job: cancelled };
        }
        return { action: 'CANCELLED', job: existing };
      }

      if (workerId && existing.workerId && existing.workerId !== workerId) {
        return { action: 'STALE_LEASE', job: existing };
      }

      const canRetry =
        failure.retryable &&
        existing.attemptCount < existing.maxAttempts &&
        ACTIVE_RUNNING_STATUSES.has(existing.status as DurableJobStatus);

      if (canRetry) {
        const retryDelayMs = computeRetryBackoffMs(existing.attemptCount, options);
        const nextRunAt = new Date(now.getTime() + retryDelayMs);
        const updated = await tx.analysisJob.update({
          where: { id: jobId },
          data: {
            status: 'QUEUED',
            workerId: null,
            leaseExpiresAt: null,
            deadlineAt: null,
            nextRunAt,
            errorCategory: failure.category,
            errorCode: failure.code,
            errorMessage: failure.message,
            lastErrorAt: now,
            currentStageLabel: `Scheduled retry ${existing.attemptCount + 1}/${existing.maxAttempts} in ${retryDelayMs}ms`,
          },
        });

        await tx.jobEvent.create({
          data: {
            jobId,
            eventType: 'STATUS_TRANSITION',
            fromStatus: existing.status,
            toStatus: 'QUEUED',
            workerId,
            attemptNumber: existing.attemptCount,
            message: `Transient failure (${failure.code}); scheduled retry in ${retryDelayMs}ms (attempt ${existing.attemptCount}/${existing.maxAttempts})`,
            metadata: JSON.stringify({
              errorCategory: failure.category,
              errorCode: failure.code,
              retryDelayMs,
              nextRunAt: nextRunAt.toISOString(),
            }),
          },
        });

        await tx.jobAuditLog.create({
          data: {
            jobId,
            stage: existing.status,
            level: 'WARN',
            message: `[${failure.category}:${failure.code}] ${failure.message} — retrying in ${retryDelayMs}ms`,
          },
        });

        return { action: 'RETRIED', job: updated, retryDelayMs, nextRunAt };
      }

      assertValidJobTransition(existing.status, 'FAILED');

      const updated = await tx.analysisJob.update({
        where: { id: jobId },
        data: {
          status: 'FAILED',
          workerId: null,
          leaseExpiresAt: null,
          deadlineAt: null,
          nextRunAt: null,
          errorCategory: failure.category,
          errorCode: failure.code,
          errorMessage: failure.message,
          lastErrorAt: now,
          completedAt: now,
          durationMs: options.durationMs ?? existing.durationMs,
          currentStageLabel: `Failed (${failure.category}: ${failure.code})`,
        },
      });

      await tx.jobEvent.create({
        data: {
          jobId,
          eventType: 'JOB_FAILED',
          fromStatus: existing.status,
          toStatus: 'FAILED',
          workerId,
          attemptNumber: existing.attemptCount,
          message: `[${failure.category}:${failure.code}] ${failure.message}`,
          metadata: JSON.stringify({
            errorCategory: failure.category,
            errorCode: failure.code,
            retryable: failure.retryable,
            attemptCount: existing.attemptCount,
            maxAttempts: existing.maxAttempts,
          }),
        },
      });

      await tx.jobAuditLog.create({
        data: {
          jobId,
          stage: 'FAILED',
          level: 'ERROR',
          message: `[${failure.category}:${failure.code}] ${failure.message}`,
        },
      });

      return { action: 'FAILED', job: updated };
    });
  }

  async releaseWorkerLease(
    jobId: string,
    workerId: string,
    reason = 'Worker graceful shutdown released job back to queue'
  ): Promise<boolean> {
    const now = new Date();
    return this.db.$transaction(async (tx) => {
      const existing = await tx.analysisJob.findUnique({ where: { id: jobId } });
      if (
        !existing ||
        existing.workerId !== workerId ||
        !ACTIVE_RUNNING_STATUSES.has(existing.status as DurableJobStatus)
      ) {
        return false;
      }

      if (existing.cancelRequestedAt !== null) {
        await tx.analysisJob.update({
          where: { id: jobId },
          data: {
            status: 'CANCELLED',
            cancelledAt: existing.cancelledAt ?? now,
            completedAt: existing.completedAt ?? now,
            workerId: null,
            leaseExpiresAt: null,
            deadlineAt: null,
            nextRunAt: null,
            errorCategory: 'CANCELLED',
          },
        });
        return true;
      }

      // Give interrupted job a chance to re-run without permanently consuming its failure budget
      await tx.analysisJob.update({
        where: { id: jobId },
        data: {
          status: 'QUEUED',
          workerId: null,
          leaseExpiresAt: null,
          deadlineAt: null,
          nextRunAt: now,
          attemptCount: Math.max(0, existing.attemptCount - 1),
          currentStageLabel: 'Returned to queue on graceful worker shutdown',
        },
      });

      await tx.jobEvent.create({
        data: {
          jobId,
          eventType: 'STALE_RECOVERED',
          fromStatus: existing.status,
          toStatus: 'QUEUED',
          workerId,
          attemptNumber: existing.attemptCount,
          message: reason,
        },
      });

      return true;
    });
  }

  /**
   * Reclaims interrupted jobs whose worker lease or execution deadline expired cleanly.
   */
  async recoverStaleJobs(
    nowOrOptions: Date | RecoverStaleJobsOptions = new Date()
  ): Promise<RecoverStaleJobsSummary> {
    const now = nowOrOptions instanceof Date ? nowOrOptions : nowOrOptions.now ?? new Date();
    const baseDelayMs =
      nowOrOptions instanceof Date ? 0 : nowOrOptions.baseDelayMs ?? 0;
    const maxDelayMs =
      nowOrOptions instanceof Date ? 0 : nowOrOptions.maxDelayMs ?? 60_000;

    return this.db.$transaction(async (tx) => {
      const staleJobs = await tx.analysisJob.findMany({
        where: {
          status: { in: Array.from(ACTIVE_RUNNING_STATUSES) },
          OR: [{ leaseExpiresAt: { lt: now } }, { deadlineAt: { lt: now } }],
        },
      });

      let requeued = 0;
      let failed = 0;

      for (const job of staleJobs) {
        if (job.cancelRequestedAt !== null) {
          await tx.analysisJob.update({
            where: { id: job.id },
            data: {
              status: 'CANCELLED',
              cancelledAt: job.cancelledAt ?? now,
              completedAt: job.completedAt ?? now,
              workerId: null,
              leaseExpiresAt: null,
              deadlineAt: null,
              nextRunAt: null,
              errorCategory: 'CANCELLED',
            },
          });
          await tx.jobEvent.create({
            data: {
              jobId: job.id,
              eventType: 'JOB_CANCELLED',
              fromStatus: job.status,
              toStatus: 'CANCELLED',
              workerId: job.workerId,
              attemptNumber: job.attemptCount,
              message: 'Finalized pending cancellation during stale job recovery',
            },
          });
          continue;
        }

        const isDeadlineTimeout = Boolean(job.deadlineAt && job.deadlineAt < now);
        const failureCode = isDeadlineTimeout ? 'JOB_TIMEOUT' : 'WORKER_CRASH_MAX_RETRIES';
        const failureCategory: FailureCategory = isDeadlineTimeout ? 'TIMEOUT' : 'TRANSIENT';

        if (job.attemptCount < job.maxAttempts) {
          const delayMs =
            baseDelayMs > 0
              ? computeRetryBackoffMs(job.attemptCount, {
                  baseDelayMs,
                  maxDelayMs,
                  jitterRatio: 0,
                })
              : 0;
          const nextRunAt = new Date(now.getTime() + delayMs);

          await tx.analysisJob.update({
            where: { id: job.id },
            data: {
              status: 'QUEUED',
              workerId: null,
              leaseExpiresAt: null,
              deadlineAt: null,
              nextRunAt,
              errorCategory: failureCategory,
              errorCode: isDeadlineTimeout ? 'JOB_TIMEOUT' : 'WORKER_LEASE_EXPIRED',
              lastErrorAt: now,
              currentStageLabel: `Recovered from interruption; queued for attempt ${job.attemptCount + 1}/${job.maxAttempts}`,
            },
          });

          await tx.jobEvent.create({
            data: {
              jobId: job.id,
              eventType: 'STALE_RECOVERED',
              fromStatus: job.status,
              toStatus: 'QUEUED',
              workerId: job.workerId,
              attemptNumber: job.attemptCount,
              message: `Recovered stale job back to QUEUED after ${
                isDeadlineTimeout ? 'deadline timeout' : 'lease expiration'
              } (${job.attemptCount}/${job.maxAttempts})`,
            },
          });

          await tx.jobAuditLog.create({
            data: {
              jobId: job.id,
              stage: 'QUEUED',
              level: 'WARN',
              message: `Recovered interrupted job from ${job.status} (attempt ${job.attemptCount}/${job.maxAttempts})`,
            },
          });

          requeued += 1;
        } else {
          await tx.analysisJob.update({
            where: { id: job.id },
            data: {
              status: 'FAILED',
              errorCategory: failureCategory,
              errorCode: failureCode,
              errorMessage: isDeadlineTimeout
                ? 'Job exceeded maximum execution deadline across all allowed attempts.'
                : 'Job failed after exhausting worker recovery retries.',
              completedAt: now,
              lastErrorAt: now,
              workerId: null,
              leaseExpiresAt: null,
              deadlineAt: null,
              nextRunAt: null,
            },
          });

          await tx.jobEvent.create({
            data: {
              jobId: job.id,
              eventType: 'JOB_FAILED',
              fromStatus: job.status,
              toStatus: 'FAILED',
              workerId: job.workerId,
              attemptNumber: job.attemptCount,
              message: `Marked FAILED after exhausting recovery retries (${failureCode})`,
            },
          });

          await tx.jobAuditLog.create({
            data: {
              jobId: job.id,
              stage: 'FAILED',
              level: 'ERROR',
              message: `Marked FAILED (${failureCode}) after exhausting recovery retries`,
            },
          });

          failed += 1;
        }
      }

      return { requeued, failed };
    });
  }

  async upsertDiscoveredPage(
    jobId: string,
    userId: string,
    input: UpsertDiscoveredPageInput
  ) {
    const ownerJob = await this.db.analysisJob.findFirst({
      where: { id: jobId, userId },
      select: { id: true },
    });
    if (!ownerJob) {
      throw new NotFoundError('Analysis job not found');
    }

    const normalizedUrl = normalizePageUrl(input.url);
    return this.db.discoveredPage.upsert({
      where: {
        jobId_normalizedUrl: {
          jobId,
          normalizedUrl,
        },
      },
      create: {
        jobId,
        url: input.url,
        normalizedUrl,
        depth: input.depth ?? 0,
        isEntryPage: input.isEntryPage ?? false,
        status: input.status ?? 'DISCOVERED',
        httpStatus: input.httpStatus ?? null,
        errorCode: input.errorCode ?? null,
      },
      update: {
        status: input.status ?? undefined,
        httpStatus: input.httpStatus ?? undefined,
        errorCode: input.errorCode ?? undefined,
        inspectedAt: input.status === 'COMPLETED' ? new Date() : undefined,
      },
    });
  }

  async recordPageEvidenceAndScreenshots(
    jobId: string,
    userId: string,
    input: RecordPageEvidenceInput
  ) {
    if (input.domSnapshotStorageKey) {
      assertSafeObjectStorageKey(input.domSnapshotStorageKey, 'domSnapshotStorageKey');
    }
    for (const s of input.screenshots ?? []) {
      assertSafeObjectStorageKey(s.storageKey, 'screenshot.storageKey');
    }

    return this.db.$transaction(async (tx) => {
      const ownerJob = await tx.analysisJob.findFirst({
        where: { id: jobId, userId },
        select: { id: true, attemptCount: true },
      });
      if (!ownerJob) {
        throw new NotFoundError('Analysis job not found');
      }

      const normalizedUrl = normalizePageUrl(input.pageUrl);
      const discovered =
        input.discoveredPageId ??
        (
          await tx.discoveredPage.upsert({
            where: {
              jobId_normalizedUrl: { jobId, normalizedUrl },
            },
            create: {
              jobId,
              url: input.pageUrl,
              normalizedUrl,
              status: 'COMPLETED',
              inspectedAt: new Date(),
            },
            update: {
              status: 'COMPLETED',
              inspectedAt: new Date(),
            },
          })
        ).id;

      const evidence = await tx.pageEvidence.upsert({
        where: {
          jobId_pageUrl: {
            jobId,
            pageUrl: input.pageUrl,
          },
        },
        create: {
          jobId,
          discoveredPageId: discovered,
          pageUrl: input.pageUrl,
          pageTitle: input.pageTitle,
          metaTags: JSON.stringify(input.metaTags),
          domStructure: JSON.stringify(input.domStructure),
          computedTypography: JSON.stringify(input.computedTypography),
          computedColors: JSON.stringify(input.computedColors),
          computedSpacing: JSON.stringify(input.computedSpacing),
          detectedComponents: JSON.stringify(input.detectedComponents),
          domNodeCount: input.domNodeCount,
          domSnapshotStorageKey: input.domSnapshotStorageKey ?? null,
        },
        update: {
          discoveredPageId: discovered,
          pageTitle: input.pageTitle,
          metaTags: JSON.stringify(input.metaTags),
          domStructure: JSON.stringify(input.domStructure),
          computedTypography: JSON.stringify(input.computedTypography),
          computedColors: JSON.stringify(input.computedColors),
          computedSpacing: JSON.stringify(input.computedSpacing),
          detectedComponents: JSON.stringify(input.detectedComponents),
          domNodeCount: input.domNodeCount,
          domSnapshotStorageKey: input.domSnapshotStorageKey ?? null,
        },
      });

      for (const s of input.screenshots ?? []) {
        await tx.visualScreenshot.upsert({
          where: {
            evidenceId_viewportType: {
              evidenceId: evidence.id,
              viewportType: s.viewportType,
            },
          },
          create: {
            evidenceId: evidence.id,
            viewportType: s.viewportType,
            width: s.width,
            height: s.height,
            storageBucket: s.storageBucket ?? 'rebuildiq-artifacts',
            storageKey: s.storageKey,
            fileHash: s.fileHash,
            fileSizeBytes: s.fileSizeBytes,
            mimeType: s.mimeType ?? 'image/png',
          },
          update: {
            width: s.width,
            height: s.height,
            storageBucket: s.storageBucket ?? 'rebuildiq-artifacts',
            storageKey: s.storageKey,
            fileHash: s.fileHash,
            fileSizeBytes: s.fileSizeBytes,
            mimeType: s.mimeType ?? 'image/png',
          },
        });
      }

      if (input.discoveredPageId) {
        await tx.discoveredPage.update({
          where: { id: input.discoveredPageId },
          data: { status: 'COMPLETED', inspectedAt: new Date() },
        });
      }

      const eventKey = input.eventIdempotencyKey ?? `evidence:${normalizedUrl}`;
      await tx.jobEvent.upsert({
        where: {
          jobId_idempotencyKey: {
            jobId,
            idempotencyKey: eventKey,
          },
        },
        create: {
          jobId,
          eventType: 'EVIDENCE_CAPTURED',
          attemptNumber: ownerJob.attemptCount,
          message: `Captured DOM evidence and ${input.screenshots?.length ?? 0} screenshot(s) for ${input.pageUrl}`,
          idempotencyKey: eventKey,
        },
        update: {},
      });

      return tx.pageEvidence.findUniqueOrThrow({
        where: { id: evidence.id },
        include: { screenshots: true },
      });
    });
  }

  async saveAnalysisResultsAndBlueprint(
    jobId: string,
    userId: string,
    input: SaveAnalysisAndBlueprintInput
  ) {
    if (input.rawArtifactStorageKey) {
      assertSafeObjectStorageKey(input.rawArtifactStorageKey, 'rawArtifactStorageKey');
    }
    if (input.blueprintStorageKey) {
      assertSafeObjectStorageKey(input.blueprintStorageKey, 'blueprintStorageKey');
    }
    if (
      input.confidenceScore !== undefined &&
      input.confidenceScore !== null &&
      (input.confidenceScore < 0 || input.confidenceScore > 1)
    ) {
      throw new ValidationError('confidenceScore must be between 0 and 1');
    }

    const version = input.blueprintVersion ?? '1.0.0';

    return this.db.$transaction(async (tx) => {
      const existingJob = await tx.analysisJob.findFirst({
        where: { id: jobId, userId },
      });
      if (!existingJob) {
        throw new NotFoundError('Analysis job not found');
      }

      if (input.markCompleted) {
        assertValidJobTransition(existingJob.status, 'COMPLETED');
      }

      const analysisResult = await tx.analysisResult.upsert({
        where: { jobId },
        create: {
          jobId,
          provider: input.provider,
          modelName: input.modelName,
          architectureSummary: input.architectureSummary,
          detectedPatterns: JSON.stringify(input.detectedPatterns),
          designTokenSummary: JSON.stringify(input.designTokenSummary),
          evidenceCoverage: JSON.stringify(input.evidenceCoverage),
          confidenceScore: input.confidenceScore ?? null,
          rawArtifactStorageKey: input.rawArtifactStorageKey ?? null,
        },
        update: {
          provider: input.provider,
          modelName: input.modelName,
          architectureSummary: input.architectureSummary,
          detectedPatterns: JSON.stringify(input.detectedPatterns),
          designTokenSummary: JSON.stringify(input.designTokenSummary),
          evidenceCoverage: JSON.stringify(input.evidenceCoverage),
          confidenceScore: input.confidenceScore ?? null,
          rawArtifactStorageKey: input.rawArtifactStorageKey ?? null,
        },
      });

      const combinedMarkdown = input.prompts.map((p) => p.promptMarkdown).join('\n\n---\n\n');

      const blueprint = await tx.blueprintArtifact.upsert({
        where: {
          jobId_version: { jobId, version },
        },
        create: {
          jobId,
          analysisResultId: analysisResult.id,
          version,
          designSystemSpec: JSON.stringify(input.designSystemSpec),
          componentArchitecture: JSON.stringify(input.componentArchitecture),
          stateInteractions: JSON.stringify(input.stateInteractions),
          recommendedStack: JSON.stringify(input.recommendedStack),
          antigravityPrompts: combinedMarkdown,
          blueprintStorageKey: input.blueprintStorageKey ?? null,
        },
        update: {
          analysisResultId: analysisResult.id,
          designSystemSpec: JSON.stringify(input.designSystemSpec),
          componentArchitecture: JSON.stringify(input.componentArchitecture),
          stateInteractions: JSON.stringify(input.stateInteractions),
          recommendedStack: JSON.stringify(input.recommendedStack),
          antigravityPrompts: combinedMarkdown,
          blueprintStorageKey: input.blueprintStorageKey ?? null,
        },
      });

      for (const prompt of input.prompts) {
        const targetTool = prompt.targetTool ?? 'antigravity';
        await tx.implementationPrompt.upsert({
          where: {
            blueprintId_targetTool_phaseNumber: {
              blueprintId: blueprint.id,
              targetTool,
              phaseNumber: prompt.phaseNumber,
            },
          },
          create: {
            blueprintId: blueprint.id,
            jobId,
            phaseNumber: prompt.phaseNumber,
            targetTool,
            title: prompt.title,
            objective: prompt.objective,
            promptMarkdown: prompt.promptMarkdown,
            promptHash: sha256Hex(prompt.promptMarkdown),
            isEditedByUser: prompt.isEditedByUser ?? false,
          },
          update: {
            title: prompt.title,
            objective: prompt.objective,
            promptMarkdown: prompt.promptMarkdown,
            promptHash: sha256Hex(prompt.promptMarkdown),
            isEditedByUser: prompt.isEditedByUser ?? undefined,
            version: { increment: 1 },
          },
        });
      }

      if (input.markCompleted) {
        await tx.analysisJob.update({
          where: { id: jobId },
          data: {
            status: 'COMPLETED',
            progressPercent: 100,
            completedAt: new Date(),
            workerId: null,
            leaseExpiresAt: null,
          },
        });
      }

      await tx.jobEvent.upsert({
        where: {
          jobId_idempotencyKey: {
            jobId,
            idempotencyKey: `blueprint:${version}`,
          },
        },
        create: {
          jobId,
          eventType: 'BLUEPRINT_GENERATED',
          fromStatus: existingJob.status,
          toStatus: input.markCompleted ? 'COMPLETED' : existingJob.status,
          attemptNumber: existingJob.attemptCount,
          message: `Persisted analysis result and blueprint v${version} (${input.prompts.length} prompts)`,
          idempotencyKey: `blueprint:${version}`,
        },
        update: {},
      });

      return {
        analysisResult,
        blueprint: await tx.blueprintArtifact.findUniqueOrThrow({
          where: { id: blueprint.id },
          include: { prompts: { orderBy: { phaseNumber: 'asc' } } },
        }),
      };
    });
  }

  async recordExport(jobId: string, userId: string, input: RecordExportInput) {
    if (input.storageKey) {
      assertSafeObjectStorageKey(input.storageKey, 'export.storageKey');
    }

    const expiresInDays = input.expiresInDays ?? 7;
    const expiresAt = new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000);

    return this.db.$transaction(async (tx) => {
      const ownerJob = await tx.analysisJob.findFirst({
        where: { id: jobId, userId },
        select: { id: true, attemptCount: true },
      });
      if (!ownerJob) {
        throw new NotFoundError('Analysis job not found');
      }

      const record = await tx.exportRecord.create({
        data: {
          jobId,
          userId,
          format: input.format,
          storageKey: input.storageKey ?? null,
          fileHash: input.fileHash ?? null,
          fileSizeBytes: input.fileSizeBytes ?? null,
          status: input.status ?? 'READY',
          expiresAt,
        },
      });

      await tx.jobEvent.create({
        data: {
          jobId,
          eventType: 'EXPORT_CREATED',
          attemptNumber: ownerJob.attemptCount,
          message: `Generated ${input.format} export record`,
          metadata: JSON.stringify({ exportId: record.id, format: input.format }),
        },
      });

      return record;
    });
  }

  async markExportDownloaded(exportId: string, userId: string) {
    const existing = await this.db.exportRecord.findFirst({
      where: { id: exportId, userId },
    });
    if (!existing) {
      throw new NotFoundError('Export record not found');
    }

    return this.db.exportRecord.update({
      where: { id: existing.id },
      data: { downloadedAt: new Date() },
    });
  }

  async deleteJobForUser(jobId: string, userId: string): Promise<DeletedJobStorageCleanup> {
    return this.db.$transaction(async (tx) => {
      const job = await tx.analysisJob.findFirst({
        where: { id: jobId, userId },
        include: {
          pageEvidence: { include: { screenshots: true } },
          analysisResult: true,
          blueprintArtifacts: true,
          exportRecords: true,
        },
      });

      if (!job) {
        throw new NotFoundError('Analysis job not found');
      }

      const storageKeysToRemove = collectJobStorageKeys(job);
      await tx.analysisJob.delete({ where: { id: job.id } });

      return {
        deletedJobId: job.id,
        storageKeysToRemove,
      };
    });
  }

  async purgeExpiredRetentionData(now = new Date()): Promise<RetentionPurgeSummary> {
    return this.db.$transaction(async (tx) => {
      const expiredExports = await tx.exportRecord.findMany({
        where: { expiresAt: { lte: now } },
        select: { id: true, storageKey: true },
      });

      const expiredJobs = await tx.analysisJob.findMany({
        where: { expiresAt: { not: null, lte: now } },
        include: {
          pageEvidence: { include: { screenshots: true } },
          analysisResult: true,
          blueprintArtifacts: true,
          exportRecords: true,
        },
      });

      const keys = new Set<string>();
      for (const exp of expiredExports) {
        if (exp.storageKey) keys.add(exp.storageKey);
      }
      for (const job of expiredJobs) {
        for (const k of collectJobStorageKeys(job)) {
          keys.add(k);
        }
      }

      const exportDel = await tx.exportRecord.deleteMany({
        where: { id: { in: expiredExports.map((e) => e.id) } },
      });
      const jobDel = await tx.analysisJob.deleteMany({
        where: { id: { in: expiredJobs.map((j) => j.id) } },
      });

      return {
        expiredExportsDeleted: exportDel.count,
        expiredJobsDeleted: jobDel.count,
        storageKeysToRemove: Array.from(keys),
      };
    });
  }

  async completeJobIdempotently(
    jobId: string,
    userId: string,
    workerId: string,
    input: SaveAnalysisAndBlueprintInput & { durationMs?: number }
  ) {
    if (input.rawArtifactStorageKey) {
      assertSafeObjectStorageKey(input.rawArtifactStorageKey, 'rawArtifactStorageKey');
    }
    if (input.blueprintStorageKey) {
      assertSafeObjectStorageKey(input.blueprintStorageKey, 'blueprintStorageKey');
    }
    if (
      input.confidenceScore !== undefined &&
      input.confidenceScore !== null &&
      (input.confidenceScore < 0 || input.confidenceScore > 1)
    ) {
      throw new ValidationError('confidenceScore must be between 0 and 1');
    }

    const version = input.blueprintVersion ?? '1.0.0';
    const now = new Date();

    return this.db.$transaction(async (tx) => {
      const existingJob = await tx.analysisJob.findFirst({
        where: { id: jobId, userId },
      });
      if (!existingJob) {
        throw new NotFoundError('Analysis job not found');
      }

      if (existingJob.status === 'COMPLETED') {
        const [existingResult, existingBlueprint] = await Promise.all([
          tx.analysisResult.findUnique({ where: { jobId } }),
          tx.blueprintArtifact.findUnique({
            where: { jobId_version: { jobId, version } },
            include: { prompts: { orderBy: { phaseNumber: 'asc' } } },
          }),
        ]);
        return {
          analysisResult: existingResult,
          blueprint: existingBlueprint,
          job: existingJob,
          deduplicated: true,
        };
      }

      if (existingJob.status === 'CANCELLED' || existingJob.cancelRequestedAt !== null) {
        throw new JobCancelledError('Cannot complete a cancelled analysis job');
      }

      if (existingJob.workerId && existingJob.workerId !== workerId) {
        throw new StaleWorkerLeaseError(jobId, workerId);
      }

      assertValidJobTransition(existingJob.status, 'COMPLETED');

      const analysisResult = await tx.analysisResult.upsert({
        where: { jobId },
        create: {
          jobId,
          provider: input.provider,
          modelName: input.modelName,
          architectureSummary: input.architectureSummary,
          detectedPatterns: JSON.stringify(input.detectedPatterns),
          designTokenSummary: JSON.stringify(input.designTokenSummary),
          evidenceCoverage: JSON.stringify(input.evidenceCoverage),
          confidenceScore: input.confidenceScore ?? null,
          rawArtifactStorageKey: input.rawArtifactStorageKey ?? null,
        },
        update: {
          provider: input.provider,
          modelName: input.modelName,
          architectureSummary: input.architectureSummary,
          detectedPatterns: JSON.stringify(input.detectedPatterns),
          designTokenSummary: JSON.stringify(input.designTokenSummary),
          evidenceCoverage: JSON.stringify(input.evidenceCoverage),
          confidenceScore: input.confidenceScore ?? null,
          rawArtifactStorageKey: input.rawArtifactStorageKey ?? null,
        },
      });

      const combinedMarkdown = input.prompts
        .map((p) => `# Phase ${p.phaseNumber}: ${p.title}\n\n${p.promptMarkdown}`)
        .join('\n\n---\n\n');

      const blueprint = await tx.blueprintArtifact.upsert({
        where: { jobId_version: { jobId, version } },
        create: {
          jobId,
          analysisResultId: analysisResult.id,
          version,
          designSystemSpec: JSON.stringify(input.designSystemSpec),
          componentArchitecture: JSON.stringify(input.componentArchitecture),
          stateInteractions: JSON.stringify(input.stateInteractions),
          recommendedStack: JSON.stringify(input.recommendedStack),
          antigravityPrompts: combinedMarkdown,
          blueprintStorageKey: input.blueprintStorageKey ?? null,
        },
        update: {
          analysisResultId: analysisResult.id,
          designSystemSpec: JSON.stringify(input.designSystemSpec),
          componentArchitecture: JSON.stringify(input.componentArchitecture),
          stateInteractions: JSON.stringify(input.stateInteractions),
          recommendedStack: JSON.stringify(input.recommendedStack),
          antigravityPrompts: combinedMarkdown,
          blueprintStorageKey: input.blueprintStorageKey ?? null,
        },
      });

      for (const prompt of input.prompts) {
        const targetTool = prompt.targetTool ?? 'antigravity';
        await tx.implementationPrompt.upsert({
          where: {
            blueprintId_targetTool_phaseNumber: {
              blueprintId: blueprint.id,
              targetTool,
              phaseNumber: prompt.phaseNumber,
            },
          },
          create: {
            blueprintId: blueprint.id,
            jobId,
            phaseNumber: prompt.phaseNumber,
            targetTool,
            title: prompt.title,
            objective: prompt.objective,
            promptMarkdown: prompt.promptMarkdown,
            promptHash: sha256Hex(prompt.promptMarkdown),
            isEditedByUser: prompt.isEditedByUser ?? false,
          },
          update: {
            title: prompt.title,
            objective: prompt.objective,
            promptMarkdown: prompt.promptMarkdown,
            promptHash: sha256Hex(prompt.promptMarkdown),
            isEditedByUser: prompt.isEditedByUser ?? undefined,
          },
        });
      }

      const finalTotalUnits = Math.max(existingJob.progressTotalUnits, 1);
      const durationMs =
        input.durationMs ??
        (existingJob.startedAt
          ? Math.max(0, now.getTime() - existingJob.startedAt.getTime())
          : null);

      const updateRes = await tx.analysisJob.updateMany({
        where: {
          id: jobId,
          userId,
          status: existingJob.status,
          cancelRequestedAt: null,
        },
        data: {
          status: 'COMPLETED',
          progressPercent: 100,
          progressCompletedUnits: finalTotalUnits,
          progressTotalUnits: finalTotalUnits,
          currentStageLabel: defaultStageLabelForStatus('COMPLETED'),
          completedAt: now,
          durationMs,
          workerId: null,
          leaseExpiresAt: null,
          deadlineAt: null,
          nextRunAt: null,
        },
      });

      if (updateRes.count !== 1) {
        throw new StaleWorkerLeaseError(jobId, workerId);
      }

      await tx.jobEvent.upsert({
        where: {
          jobId_idempotencyKey: {
            jobId,
            idempotencyKey: `job-completed:${jobId}:${version}`,
          },
        },
        create: {
          jobId,
          eventType: 'BLUEPRINT_GENERATED',
          fromStatus: existingJob.status,
          toStatus: 'COMPLETED',
          workerId,
          attemptNumber: existingJob.attemptCount,
          message: `Completed analysis and generated blueprint v${version} (${input.prompts.length} prompts)`,
          idempotencyKey: `job-completed:${jobId}:${version}`,
        },
        update: {},
      });

      await tx.jobAuditLog.create({
        data: {
          jobId,
          stage: 'COMPLETED',
          level: 'INFO',
          message: `Completed analysis and generated blueprint v${version}`,
        },
      });

      const [completedJob, hydratedBlueprint] = await Promise.all([
        tx.analysisJob.findUniqueOrThrow({ where: { id: jobId } }),
        tx.blueprintArtifact.findUniqueOrThrow({
          where: { id: blueprint.id },
          include: { prompts: { orderBy: { phaseNumber: 'asc' } } },
        }),
      ]);

      return {
        analysisResult,
        blueprint: hydratedBlueprint,
        job: completedJob,
        deduplicated: false,
      };
    });
  }

  async getUserQuotaUsage(userId: string, now = new Date()): Promise<UserQuotaUsage> {
    const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const activeStatuses: DurableJobStatus[] = [
      'PENDING',
      'VALIDATING',
      'QUEUED',
      'INSPECTING',
      'EXTRACTING_EVIDENCE',
      'ANALYZING_AI',
      'GENERATING_BLUEPRINT',
    ];

    const [activeJobs, runningJobs, dailyJobs] = await Promise.all([
      this.db.analysisJob.count({
        where: { userId, status: { in: activeStatuses } },
      }),
      this.db.analysisJob.count({
        where: { userId, status: { in: Array.from(ACTIVE_RUNNING_STATUSES) } },
      }),
      this.db.analysisJob.count({
        where: { userId, createdAt: { gte: dayAgo } },
      }),
    ]);

    return { activeJobs, runningJobs, dailyJobs };
  }

  async getJobStatusSnapshot(
    jobId: string,
    userId: string,
    afterTimestamp?: string | null
  ): Promise<JobStatusSnapshot> {
    const job = await this.db.analysisJob.findFirst({
      where: { id: jobId, userId },
      include: {
        discoveredPages: { select: { status: true } },
        pageEvidence: { select: { id: true, screenshots: { select: { id: true } } } },
        analysisResult: { select: { id: true } },
        blueprintArtifacts: { select: { id: true } },
        jobEvents: {
          where: afterTimestamp
            ? { createdAt: { gt: new Date(afterTimestamp) } }
            : undefined,
          orderBy: { createdAt: 'asc' },
          take: 50,
        },
        jobAuditLogs: {
          orderBy: { timestamp: 'asc' },
          take: 50,
        },
      },
    });

    if (!job) {
      throw new NotFoundError('Analysis job not found');
    }

    let viewportsTarget = 1;
    try {
      const parsed = JSON.parse(job.viewportsConfig);
      if (Array.isArray(parsed) && parsed.length > 0) {
        viewportsTarget = parsed.length;
      }
    } catch {
      viewportsTarget = 1;
    }

    const pagesDiscovered = Math.max(1, job.discoveredPages.length);
    const pagesCompleted = job.discoveredPages.filter((p) => p.status === 'COMPLETED').length;
    const pagesFailed = job.discoveredPages.filter((p) => p.status === 'FAILED').length;
    const screenshotsCaptured = job.pageEvidence.reduce(
      (sum, ev) => sum + ev.screenshots.length,
      0
    );

    const progress = buildProgressSnapshot({
      status: job.status,
      completedUnits: job.progressCompletedUnits,
      totalUnits: job.progressTotalUnits,
      currentStageLabel: job.currentStageLabel,
      workBreakdown: {
        pagesDiscovered,
        pagesCompleted,
        pagesFailed,
        screenshotsCaptured,
        viewportsTarget,
        aiAnalyzed: Boolean(job.analysisResult),
        blueprintGenerated: job.blueprintArtifacts.length > 0,
      },
    });

    return {
      job: {
        id: job.id,
        targetUrl: job.targetUrl,
        normalizedDomain: job.normalizedDomain,
        status: job.status as DurableJobStatus,
        attemptCount: job.attemptCount,
        maxAttempts: job.maxAttempts,
        workerId: job.workerId,
        nextRunAt: job.nextRunAt ? job.nextRunAt.toISOString() : null,
        timeoutMs: job.timeoutMs,
        deadlineAt: job.deadlineAt ? job.deadlineAt.toISOString() : null,
        errorCategory: (job.errorCategory as any) ?? null,
        errorCode: job.errorCode,
        errorMessage: job.errorMessage,
        durationMs: job.durationMs,
        createdAt: job.createdAt.toISOString(),
        queuedAt: job.queuedAt ? job.queuedAt.toISOString() : null,
        startedAt: job.startedAt ? job.startedAt.toISOString() : null,
        completedAt: job.completedAt ? job.completedAt.toISOString() : null,
        cancelledAt: job.cancelledAt ? job.cancelledAt.toISOString() : null,
        cancelRequestedAt: job.cancelRequestedAt ? job.cancelRequestedAt.toISOString() : null,
        cancellationReason: job.cancellationReason,
        updatedAt: job.updatedAt.toISOString(),
      },
      progress,
      recentEvents: job.jobEvents.map((ev) => ({
        id: ev.id,
        eventType: ev.eventType,
        fromStatus: ev.fromStatus,
        toStatus: ev.toStatus,
        attemptNumber: ev.attemptNumber,
        message: ev.message,
        metadata: ev.metadata
          ? (() => {
              try {
                return JSON.parse(ev.metadata);
              } catch {
                return ev.metadata;
              }
            })()
          : null,
        createdAt: ev.createdAt.toISOString(),
      })),
      auditLogs: job.jobAuditLogs.map((l) => ({
        id: l.id,
        stage: l.stage,
        level: l.level,
        message: l.message,
        timestamp: l.timestamp.toISOString(),
      })),
    };
  }

  async getOrchestrationQueueCounts(userId?: string): Promise<QueueDepthCounts> {
    const now = new Date();
    const baseWhere = userId ? { userId } : {};

    const [pending, validating, queuedReady, queuedDelayed, running, completed, failed, cancelled] =
      await Promise.all([
        this.db.analysisJob.count({ where: { ...baseWhere, status: 'PENDING' } }),
        this.db.analysisJob.count({ where: { ...baseWhere, status: 'VALIDATING' } }),
        this.db.analysisJob.count({
          where: {
            ...baseWhere,
            status: 'QUEUED',
            OR: [{ nextRunAt: null }, { nextRunAt: { lte: now } }],
          },
        }),
        this.db.analysisJob.count({
          where: {
            ...baseWhere,
            status: 'QUEUED',
            nextRunAt: { gt: now },
          },
        }),
        this.db.analysisJob.count({
          where: { ...baseWhere, status: { in: Array.from(ACTIVE_RUNNING_STATUSES) } },
        }),
        this.db.analysisJob.count({ where: { ...baseWhere, status: 'COMPLETED' } }),
        this.db.analysisJob.count({ where: { ...baseWhere, status: 'FAILED' } }),
        this.db.analysisJob.count({ where: { ...baseWhere, status: 'CANCELLED' } }),
      ]);

    return {
      pending,
      validating,
      queuedReady,
      queuedDelayed,
      running,
      completed,
      failed,
      cancelled,
    };
  }
}
