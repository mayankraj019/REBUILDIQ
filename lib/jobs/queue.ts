import type { ClaimJobOptions, JobOrchestrationRepository } from '@/lib/db/types';
import { logger } from '@/lib/logger';
import { orchestrationMetrics } from './metrics';

const log = logger.forContext('JobQueue');

export type QueueWakeupListener = (jobId: string) => void;

export interface JobQueueAdapter {
  enqueue(job: { id: string; userId?: string; user_id?: string }): Promise<void>;
  claimNext(workerId: string, leaseDurationMs: number, options?: ClaimJobOptions): Promise<any | null>;
  onEnqueue(listener: QueueWakeupListener): () => void;
}

/**
 * Durable Database-Backed Job Queue.
 * Persists queue membership, retry schedules (`nextRunAt`), and worker leases directly in
 * PostgreSQL/SQLite so zero jobs are lost across application or worker restarts, while offering
 * zero-latency in-process wakeups when web + worker share a process.
 */
export class DurableDatabaseJobQueue implements JobQueueAdapter {
  private readonly listeners = new Set<QueueWakeupListener>();

  constructor(private readonly repo: JobOrchestrationRepository) {}

  async enqueue(job: { id: string; userId?: string; user_id?: string }): Promise<void> {
    log.debug('Enqueued durable analysis job', {
      jobId: job.id,
      userId: job.userId ?? job.user_id,
    });
    for (const listener of this.listeners) {
      try {
        listener(job.id);
      } catch (err) {
        log.warn('Queue wakeup listener error', {
          jobId: job.id,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  async claimNext(
    workerId: string,
    leaseDurationMs: number,
    options: ClaimJobOptions = {}
  ): Promise<any | null> {
    const claimed = await this.repo.claimNextQueuedJob(workerId, leaseDurationMs, options);
    if (!claimed) {
      return null;
    }

    orchestrationMetrics.increment('jobsClaimed');
    const queuedAtRaw = claimed.queuedAt ?? claimed.queued_at ?? claimed.createdAt ?? claimed.created_at;
    if (queuedAtRaw) {
      const waitMs = Math.max(0, Date.now() - new Date(queuedAtRaw).getTime());
      orchestrationMetrics.recordQueueWait(waitMs);
    }

    return claimed;
  }

  onEnqueue(listener: QueueWakeupListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
