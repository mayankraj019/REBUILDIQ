/**
 * RebuildIQ Decoupled Browser & AI Worker
 *
 * Runs as a standalone background process or container independently from the Next.js web application.
 * Claims durable queued analysis jobs from Supabase Postgres / Prisma, executes multi-stage inspection
 * under lease & timeout controls, recovers stale crashed jobs, and drains gracefully on termination.
 */

import { prisma } from '../lib/db/prisma';
import { PrismaAnalysisRepository } from '../lib/db/repositories/prisma-analysis-repository';
import { SupabaseAnalysisRepository } from '../lib/db/repositories/supabase-analysis-repository';
import type { JobOrchestrationRepository } from '../lib/db/types';
import { createSupabaseAdminClient, hasSupabaseAdminConfig } from '../lib/supabase/admin';
import { logger } from '../lib/logger';
import { getServerEnv } from '../lib/config/env';
import {
  AnalysisJobProcessor,
  DefaultAnalysisBackend,
  DurableDatabaseJobQueue,
  WorkerRunner,
  getQuotaPolicyFromEnv,
  getResourceLimitsFromEnv,
} from '../lib/jobs';
import {
  PlaywrightInspectionBackend,
  resolveChromiumExecutablePath,
} from '../lib/inspection';
import { resolveArtifactStorageService } from '../lib/storage';

const log = logger.forContext('Worker');

export interface WorkerStatus {
  isRunning: boolean;
  activeJobs: number;
  pid: number;
  concurrency: number;
  workerId: string;
}

let activeRunner: WorkerRunner | null = null;

async function resolveWorkerRepository(): Promise<{
  repo: JobOrchestrationRepository;
  backendMode: 'supabase-admin' | 'prisma';
}> {
  if (hasSupabaseAdminConfig()) {
    const adminClient = createSupabaseAdminClient();
    const { error } = await adminClient.from('analysis_jobs').select('id').limit(1);
    if (error) {
      throw new Error(`Supabase worker probe failed: ${error.message}`);
    }
    return {
      repo: new SupabaseAnalysisRepository(adminClient),
      backendMode: 'supabase-admin',
    };
  }

  await prisma.$queryRaw`SELECT 1`;
  return {
    repo: new PrismaAnalysisRepository(prisma),
    backendMode: 'prisma',
  };
}

export function getWorkerStatus(): WorkerStatus {
  const env = getServerEnv();
  return {
    isRunning: activeRunner?.isRunning ?? false,
    activeJobs: activeRunner?.activeJobCount ?? 0,
    pid: process.pid,
    concurrency: env.MAX_CONCURRENT_BROWSER_JOBS,
    workerId: activeRunner?.workerId ?? 'uninitialized',
  };
}

export async function startWorker(): Promise<WorkerRunner> {
  const env = getServerEnv();
  const quotaPolicy = getQuotaPolicyFromEnv();
  const limits = getResourceLimitsFromEnv();

  log.info('Initializing RebuildIQ Background Job Worker...', {
    nodeEnv: env.NODE_ENV,
    concurrency: env.MAX_CONCURRENT_BROWSER_JOBS,
    maxConcurrentPerUser: quotaPolicy.maxConcurrentRunning,
    ssrfFirewallEnabled: env.ENABLE_SSRF_FIREWALL,
    aiProvider: env.AI_PROVIDER,
  });

  let repo: JobOrchestrationRepository;
  let backendMode: 'supabase-admin' | 'prisma';
  try {
    const resolved = await resolveWorkerRepository();
    repo = resolved.repo;
    backendMode = resolved.backendMode;
    log.info('Worker persistence backend connected successfully.', { backendMode });
  } catch (error) {
    log.error('Worker failed to connect to persistence database', error);
    process.exit(1);
  }

  const queue = new DurableDatabaseJobQueue(repo);
  const chromiumPath = resolveChromiumExecutablePath();
  const useStubEngine = process.env.INSPECTION_ENGINE === 'stub';
  const backend =
    !useStubEngine && (chromiumPath || process.env.INSPECTION_ENGINE === 'playwright')
      ? new PlaywrightInspectionBackend({
          storage: resolveArtifactStorageService(
            backendMode === 'supabase-admin' ? createSupabaseAdminClient() : null
          ),
          useIsolatedSubprocess: true,
          executablePath: chromiumPath,
        })
      : new DefaultAnalysisBackend();

  log.info('Configured worker inspection backend', {
    engine: backend instanceof PlaywrightInspectionBackend ? 'playwright-isolated' : 'stub',
    chromiumDetected: Boolean(chromiumPath),
  });

  const processor = new AnalysisJobProcessor(repo, backend, {
    leaseDurationMs: env.WORKER_LEASE_DURATION_MS,
    stageTimeoutMs: limits.pageTimeoutMs,
    retryBaseDelayMs: env.JOB_RETRY_BASE_DELAY_MS,
    retryMaxDelayMs: env.JOB_RETRY_MAX_DELAY_MS,
    limits,
  });

  const runner = new WorkerRunner(repo, queue, processor, {
    concurrency: env.MAX_CONCURRENT_BROWSER_JOBS,
    maxConcurrentPerUser: quotaPolicy.maxConcurrentRunning,
    leaseDurationMs: env.WORKER_LEASE_DURATION_MS,
    pollIntervalMs: env.WORKER_POLL_INTERVAL_MS,
    recoveryIntervalMs: env.WORKER_RECOVERY_INTERVAL_MS,
    retryBaseDelayMs: env.JOB_RETRY_BASE_DELAY_MS,
    retryMaxDelayMs: env.JOB_RETRY_MAX_DELAY_MS,
  });

  activeRunner = runner;
  await runner.start();

  const heartbeat = setInterval(() => {
    if (runner.isRunning) {
      log.debug('Worker heartbeat', {
        workerId: runner.workerId,
        activeJobs: runner.activeJobCount,
        memoryUsageMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
      });
    }
  }, 60_000);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`Received ${signal}. Shutting down worker gracefully...`, {
      workerId: runner.workerId,
    });
    clearInterval(heartbeat);

    await runner.stop(10_000);
    if (backendMode === 'prisma') {
      await prisma.$disconnect();
    }
    log.info('Worker exited cleanly.', { workerId: runner.workerId });
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  return runner;
}

if (
  process.argv[1]?.endsWith('worker/index.ts') ||
  process.argv[1]?.endsWith('worker/index.js')
) {
  startWorker().catch((err) => {
    log.error('Fatal unhandled error in worker runner', err);
    process.exit(1);
  });
}
