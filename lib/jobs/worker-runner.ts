import os from 'node:os';
import type { JobOrchestrationRepository } from '@/lib/db/types';
import { logger } from '@/lib/logger';
import { orchestrationMetrics } from './metrics';
import type { AnalysisJobProcessor, ProcessedJobOutcome } from './processor';
import type { JobQueueAdapter } from './queue';

const log = logger.forContext('WorkerRunner');

export interface WorkerRunnerConfig {
  workerId?: string;
  concurrency?: number;
  maxConcurrentPerUser?: number;
  leaseDurationMs?: number;
  pollIntervalMs?: number;
  recoveryIntervalMs?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
}

/**
 * Concurrency-bounded worker loop that:
 * 1. Recovers stranded stale/timed-out jobs immediately on startup & periodically.
 * 2. Claims ready QUEUED jobs without double-processing across simultaneous workers.
 * 3. Enforces per-worker and per-user concurrency caps.
 * 4. Drains gracefully on shutdown and releases unfinished leases cleanly.
 */
export class WorkerRunner {
  readonly workerId: string;
  private readonly concurrency: number;
  private readonly maxConcurrentPerUser: number;
  private readonly leaseDurationMs: number;
  private readonly pollIntervalMs: number;
  private readonly recoveryIntervalMs: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;

  private running = false;
  private shuttingDown = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private recoveryTimer: ReturnType<typeof setInterval> | null = null;
  private unsubscribeQueue: (() => void) | null = null;
  private readonly inFlight = new Map<string, Promise<ProcessedJobOutcome>>();
  private readonly shutdownController = new AbortController();

  constructor(
    private readonly repo: JobOrchestrationRepository,
    private readonly queue: JobQueueAdapter,
    private readonly processor: AnalysisJobProcessor,
    config: WorkerRunnerConfig = {}
  ) {
    this.workerId =
      config.workerId ??
      `worker-${os.hostname()}-${process.pid}-${Math.random().toString(36).slice(2, 7)}`;
    this.concurrency = Math.max(1, config.concurrency ?? 2);
    this.maxConcurrentPerUser = Math.max(1, config.maxConcurrentPerUser ?? 2);
    this.leaseDurationMs = Math.max(1000, config.leaseDurationMs ?? 60_000);
    this.pollIntervalMs = Math.max(50, config.pollIntervalMs ?? 1500);
    this.recoveryIntervalMs = Math.max(200, config.recoveryIntervalMs ?? 15_000);
    this.retryBaseDelayMs = config.retryBaseDelayMs ?? 2000;
    this.retryMaxDelayMs = config.retryMaxDelayMs ?? 60_000;
  }

  get activeJobCount(): number {
    return this.inFlight.size;
  }

  get isRunning(): boolean {
    return this.running;
  }

  async recoverStaleJobsOnce(now = new Date()) {
    const summary = await this.repo.recoverStaleJobs({
      now,
      baseDelayMs: this.retryBaseDelayMs,
      maxDelayMs: this.retryMaxDelayMs,
    });

    if (summary.requeued > 0 || summary.failed > 0) {
      orchestrationMetrics.increment(
        'jobsRecoveredFromCrash',
        summary.requeued + summary.failed
      );
      log.warn('Recovered stale/interrupted jobs', {
        workerId: this.workerId,
        ...summary,
      });
    }

    return summary;
  }

  /**
   * Claims and starts up to available concurrency slots, returning outcomes once settled.
   */
  async runAvailableCycle(): Promise<ProcessedJobOutcome[]> {
    if (this.shuttingDown) return [];

    const launched: Promise<ProcessedJobOutcome>[] = [];

    while (!this.shuttingDown && this.inFlight.size < this.concurrency) {
      const claimed = await this.queue.claimNext(this.workerId, this.leaseDurationMs, {
        maxConcurrentPerUser: this.maxConcurrentPerUser,
      });
      if (!claimed) break;

      const task = this.processor
        .processClaimedJob(claimed, this.workerId, this.shutdownController.signal)
        .finally(() => {
          this.inFlight.delete(claimed.id);
          orchestrationMetrics.setWorkerRuntime(this.running ? 1 : 0, this.inFlight.size);
        });

      this.inFlight.set(claimed.id, task);
      orchestrationMetrics.setWorkerRuntime(this.running ? 1 : 0, this.inFlight.size);
      launched.push(task);
    }

    if (launched.length === 0) {
      return [];
    }

    return Promise.all(launched);
  }

  /**
   * Non-blocking pump used by background polling loops.
   */
  private async pumpSlots(): Promise<void> {
    if (this.shuttingDown) return;

    while (!this.shuttingDown && this.inFlight.size < this.concurrency) {
      const claimed = await this.queue.claimNext(this.workerId, this.leaseDurationMs, {
        maxConcurrentPerUser: this.maxConcurrentPerUser,
      });
      if (!claimed) break;

      const task = this.processor
        .processClaimedJob(claimed, this.workerId, this.shutdownController.signal)
        .catch((err) => {
          log.error('Unhandled worker task error', err, {
            jobId: claimed.id,
            workerId: this.workerId,
          });
          return {
            jobId: claimed.id,
            outcome: 'FAILED' as const,
            attemptCount: claimed.attemptCount ?? claimed.attempt_count ?? 1,
            durationMs: 0,
          };
        })
        .finally(() => {
          this.inFlight.delete(claimed.id);
          orchestrationMetrics.setWorkerRuntime(this.running ? 1 : 0, this.inFlight.size);
          if (!this.shuttingDown) {
            void this.pumpSlots();
          }
        });

      this.inFlight.set(claimed.id, task);
      orchestrationMetrics.setWorkerRuntime(this.running ? 1 : 0, this.inFlight.size);
    }
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.shuttingDown = false;
    orchestrationMetrics.setWorkerRuntime(1, this.inFlight.size);

    // Immediately recover orphaned jobs left by any crashed prior worker instance
    await this.recoverStaleJobsOnce();

    this.unsubscribeQueue = this.queue.onEnqueue(() => {
      if (!this.shuttingDown) {
        void this.pumpSlots();
      }
    });

    await this.pumpSlots();

    this.pollTimer = setInterval(() => {
      if (!this.shuttingDown) {
        void this.pumpSlots();
      }
    }, this.pollIntervalMs);

    this.recoveryTimer = setInterval(() => {
      if (!this.shuttingDown) {
        void this.recoverStaleJobsOnce();
      }
    }, this.recoveryIntervalMs);

    log.info('Worker runner started', {
      workerId: this.workerId,
      concurrency: this.concurrency,
      maxConcurrentPerUser: this.maxConcurrentPerUser,
      leaseDurationMs: this.leaseDurationMs,
    });
  }

  async stop(graceTimeoutMs = 10_000): Promise<void> {
    if (!this.running && !this.shuttingDown) return;
    this.shuttingDown = true;
    this.running = false;

    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.recoveryTimer) {
      clearInterval(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    if (this.unsubscribeQueue) {
      this.unsubscribeQueue();
      this.unsubscribeQueue = null;
    }

    if (this.inFlight.size > 0) {
      const activeIds = Array.from(this.inFlight.keys());
      const waitPromise = Promise.allSettled(this.inFlight.values());
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        waitPromise,
        new Promise<void>((resolve) => {
          graceTimer = setTimeout(resolve, graceTimeoutMs);
        }),
      ]);
      if (graceTimer) clearTimeout(graceTimer);

      if (this.inFlight.size > 0) {
        this.shutdownController.abort(new Error('Graceful worker shutdown timeout exceeded'));
        for (const jobId of activeIds) {
          if (this.inFlight.has(jobId)) {
            await this.repo.releaseWorkerLease(jobId, this.workerId);
          }
        }
        await Promise.allSettled(this.inFlight.values());
      }
    }

    orchestrationMetrics.setWorkerRuntime(0, 0);
    log.info('Worker runner stopped cleanly', { workerId: this.workerId });
  }
}
