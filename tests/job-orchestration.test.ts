import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NotFoundError } from '@/lib/auth/middleware';
import { InvalidStateTransitionError, PrismaAnalysisRepository } from '@/lib/db';
import { SSRFError } from '@/lib/errors';
import {
  AnalysisJobProcessor,
  CategorizedJobError,
  DefaultAnalysisBackend,
  DurableDatabaseJobQueue,
  JobOrchestrator,
  QuotaExceededError,
  StaleWorkerLeaseError,
  WorkerRunner,
  orchestrationMetrics,
  type ExecutionContext,
  type InspectedPageArtifact,
  type JobExecutionBackend,
} from '@/lib/jobs';

describe('Background-Job Orchestration System (Durable DB, Workers, Retries, Timeouts, Quotas & Recovery)', () => {
  let tempDir: string;
  let dbPath: string;
  let dbUrl: string;
  let prisma: PrismaClient;
  let repo: PrismaAnalysisRepository;
  let userAId: string;
  let userBId: string;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rebuildiq-orchestration-'));
    dbPath = path.join(tempDir, 'orchestration.sqlite');
    dbUrl = `file:${dbPath}`;

    const prismaBin = path.resolve(__dirname, '../node_modules/.bin/prisma');
    const schemaPath = path.resolve(__dirname, '../prisma/schema.prisma');

    execFileSync(prismaBin, ['migrate', 'deploy', '--schema', schemaPath], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: 'pipe',
    });

    prisma = new PrismaClient({ datasources: { db: { url: dbUrl } } });
    await prisma.$connect();
    await prisma.$executeRawUnsafe('PRAGMA foreign_keys = ON;');

    repo = new PrismaAnalysisRepository(prisma);

    const userA = await prisma.user.create({
      data: {
        email: 'orch-a@rebuildiq.test',
        passwordHash: 'hash-a',
        name: 'Orchestration User A',
      },
    });
    const userB = await prisma.user.create({
      data: {
        email: 'orch-b@rebuildiq.test',
        passwordHash: 'hash-b',
        name: 'Orchestration User B',
      },
    });

    userAId = userA.id;
    userBId = userB.id;
  }, 30_000);

  beforeEach(async () => {
    await prisma.analysisJob.deleteMany({});
    orchestrationMetrics.reset();
  });

  afterAll(async () => {
    if (prisma) {
      await prisma.$disconnect();
    }
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('queues jobs non-blockingly, reports real unit progress, and completes successfully with artifacts', async () => {
    const queue = new DurableDatabaseJobQueue(repo);
    const orchestrator = new JobOrchestrator(repo, queue, {
      ssrfOptions: { resolveDns: false },
    });

    const submitted = await orchestrator.submitJob({
      userId: userAId,
      targetUrl: 'https://example.com',
      crawlDepth: 1,
      viewports: ['desktop', 'mobile'],
      idempotencyKey: 'submit-success-1',
    });

    // Returns immediately in QUEUED state without waiting for browser inspection
    expect(submitted.deduplicated).toBe(false);
    expect(submitted.job.status).toBe('QUEUED');
    expect(submitted.pollAfterMs).toBeGreaterThan(0);
    expect(submitted.job.progressCompletedUnits).toBe(1);
    expect(submitted.job.progressTotalUnits).toBe(6); // 1 preflight + 1*(1 dom + 2 viewports) + 2 (AI+BP)

    // Duplicate client submission with same idempotencyKey returns existing job
    const duplicateSubmit = await orchestrator.submitJob({
      userId: userAId,
      targetUrl: 'https://example.com',
      idempotencyKey: 'submit-success-1',
    });
    expect(duplicateSubmit.deduplicated).toBe(true);
    expect(duplicateSubmit.job.id).toBe(submitted.job.id);

    const observedProgress: number[] = [];
    const innerBackend = new DefaultAnalysisBackend({ resolveDns: false });
    const progressRecordingBackend: JobExecutionBackend = {
      validateTarget: (ctx) => innerBackend.validateTarget(ctx),
      inspectPage: async (ctx, url, depth, isEntry) => {
        const res = await innerBackend.inspectPage(ctx, url, depth, isEntry);
        const snap = await orchestrator.getJobStatus(submitted.job.id, userAId);
        observedProgress.push(snap.progress.completedUnits);
        expect(snap.progress.percent).toBeLessThan(100);
        return res;
      },
      synthesizeBlueprint: async (ctx, ev) => {
        const snap = await orchestrator.getJobStatus(submitted.job.id, userAId);
        observedProgress.push(snap.progress.completedUnits);
        expect(snap.progress.percent).toBeLessThan(100);
        return innerBackend.synthesizeBlueprint(ctx, ev);
      },
    };

    const processor = new AnalysisJobProcessor(repo, progressRecordingBackend, {
      leaseDurationMs: 10_000,
    });
    const worker = new WorkerRunner(repo, queue, processor, {
      workerId: 'worker-success',
      concurrency: 2,
      leaseDurationMs: 10_000,
    });

    const outcomes = await worker.runAvailableCycle();
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].outcome).toBe('COMPLETED');

    // Progress monotonically increased strictly from real completed units
    expect(observedProgress[0]).toBeGreaterThanOrEqual(3); // 1 preflight + 2 viewports
    expect(observedProgress[1]).toBeGreaterThan(observedProgress[0]);

    const finalStatus = await orchestrator.getJobStatus(submitted.job.id, userAId);
    expect(finalStatus.job.status).toBe('COMPLETED');
    expect(finalStatus.progress.percent).toBe(100);
    expect(finalStatus.progress.completedUnits).toBe(finalStatus.progress.totalUnits);
    expect(finalStatus.progress.workBreakdown.pagesCompleted).toBe(1);
    expect(finalStatus.progress.workBreakdown.screenshotsCaptured).toBe(2);
    expect(finalStatus.progress.workBreakdown.aiAnalyzed).toBe(true);
    expect(finalStatus.progress.workBreakdown.blueprintGenerated).toBe(true);
    expect(finalStatus.pollAfterMs).toBe(0);

    const metricsSnap = orchestrationMetrics.snapshot();
    expect(metricsSnap.counters.jobsSubmitted).toBe(1);
    expect(metricsSnap.counters.jobsDeduplicated).toBe(1);
    expect(metricsSnap.counters.jobsCompleted).toBe(1);
  });

  it('retries temporary failures with bounded exponential backoff and halts after maxAttempts', async () => {
    const queue = new DurableDatabaseJobQueue(repo);
    const orchestrator = new JobOrchestrator(repo, queue, {
      ssrfOptions: { resolveDns: false },
      defaultMaxAttempts: 3,
    });

    const { job } = await orchestrator.submitJob({
      userId: userAId,
      targetUrl: 'https://flaky.example.com',
      viewports: ['desktop'],
    });

    let calls = 0;
    const baseBackend = new DefaultAnalysisBackend({ resolveDns: false });
    const flakyBackend: JobExecutionBackend = {
      validateTarget: (ctx) => baseBackend.validateTarget(ctx),
      inspectPage: async (ctx, url, depth, isEntry) => {
        calls += 1;
        if (calls < 3) {
          const err = new Error('Upstream 503 service unavailable');
          (err as any).status = 503;
          throw err;
        }
        return baseBackend.inspectPage(ctx, url, depth, isEntry);
      },
      synthesizeBlueprint: (ctx, ev) => baseBackend.synthesizeBlueprint(ctx, ev),
    };

    const processor = new AnalysisJobProcessor(repo, flakyBackend, {
      retryBaseDelayMs: 60,
      retryMaxDelayMs: 120,
    });
    const worker = new WorkerRunner(repo, queue, processor, {
      workerId: 'worker-flaky',
      retryBaseDelayMs: 60,
      retryMaxDelayMs: 120,
    });

    // Attempt 1 -> fails transiently -> scheduled in QUEUED with nextRunAt > now
    const firstRun = await worker.runAvailableCycle();
    expect(firstRun[0].outcome).toBe('RETRIED');
    expect(firstRun[0].errorCategory).toBe('TRANSIENT');

    // Immediate claim before backoff window elapses returns empty (backoff respected)
    const tooEarly = await worker.runAvailableCycle();
    expect(tooEarly).toHaveLength(0);

    // Wait for backoff window, run Attempt 2 -> fails transiently again
    await new Promise((r) => setTimeout(r, 90));
    const secondRun = await worker.runAvailableCycle();
    expect(secondRun[0].outcome).toBe('RETRIED');

    // Wait for bounded second backoff (capped at 120ms * 1.15), Attempt 3 -> succeeds
    await new Promise((r) => setTimeout(r, 150));
    const thirdRun = await worker.runAvailableCycle();
    expect(thirdRun[0].outcome).toBe('COMPLETED');
    expect(thirdRun[0].attemptCount).toBe(3);

    // Now test exhausting maxAttempts (2 attempts max, fails every time)
    const { job: alwaysFailJob } = await orchestrator.submitJob({
      userId: userAId,
      targetUrl: 'https://always-503.example.com',
      viewports: ['desktop'],
    });
    await prisma.analysisJob.update({
      where: { id: alwaysFailJob.id },
      data: { maxAttempts: 2 },
    });

    const alwaysTransientFail: JobExecutionBackend = {
      validateTarget: async () => {},
      inspectPage: async () => {
        throw new CategorizedJobError('Connection reset', 'ECONNRESET', 'TRANSIENT', true, 503);
      },
      synthesizeBlueprint: async () => {
        throw new Error('unreachable');
      },
    };
    const failWorker = new WorkerRunner(
      repo,
      queue,
      new AnalysisJobProcessor(repo, alwaysTransientFail, {
        retryBaseDelayMs: 50,
        retryMaxDelayMs: 50,
      }),
      { workerId: 'worker-exhaust' }
    );

    const a1 = await failWorker.runAvailableCycle();
    expect(a1[0].outcome).toBe('RETRIED');
    await new Promise((r) => setTimeout(r, 70));
    const a2 = await failWorker.runAvailableCycle();
    expect(a2[0].outcome).toBe('FAILED');
    expect(a2[0].errorCategory).toBe('TRANSIENT');

    const exhaustedSnapshot = await orchestrator.getJobStatus(alwaysFailJob.id, userAId);
    expect(exhaustedSnapshot.job.status).toBe('FAILED');
    expect(exhaustedSnapshot.job.attemptCount).toBe(2);
  });

  it('never retries permanent errors (SSRF / 404 / DNS NXDOMAIN) and immediately marks FAILED', async () => {
    const queue = new DurableDatabaseJobQueue(repo);
    const orchestrator = new JobOrchestrator(repo, queue, {
      ssrfOptions: { resolveDns: false },
      defaultMaxAttempts: 3,
    });

    // Submission SSRF check blocks obvious private targets upfront
    await expect(
      orchestrator.submitJob({
        userId: userAId,
        targetUrl: 'http://169.254.169.254/latest/meta-data',
      })
    ).rejects.toThrow(SSRFError);

    // Runtime SSRF / 404 permanent error inside worker fails on attempt 1 without retry
    const { job } = await orchestrator.submitJob({
      userId: userAId,
      targetUrl: 'https://not-found.example.com',
      viewports: ['desktop'],
    });

    let inspectCalls = 0;
    const permanentFailBackend: JobExecutionBackend = {
      validateTarget: async () => {},
      inspectPage: async () => {
        inspectCalls += 1;
        const err = new Error('Target returned HTTP 404 Not Found');
        (err as any).status = 404;
        throw err;
      },
      synthesizeBlueprint: async () => {
        throw new Error('unreachable');
      },
    };

    const worker = new WorkerRunner(
      repo,
      queue,
      new AnalysisJobProcessor(repo, permanentFailBackend, { retryBaseDelayMs: 50 }),
      { workerId: 'worker-perm' }
    );

    const outcomes = await worker.runAvailableCycle();
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].outcome).toBe('FAILED');
    expect(outcomes[0].errorCategory).toBe('PERMANENT');
    expect(outcomes[0].errorCode).toBe('HTTP_404');
    expect(inspectCalls).toBe(1);

    // Second worker cycle finds nothing queued (no retries scheduled)
    expect(await worker.runAvailableCycle()).toHaveLength(0);

    const status = await orchestrator.getJobStatus(job.id, userAId);
    expect(status.job.status).toBe('FAILED');
    expect(status.job.attemptCount).toBe(1);
    expect(status.job.errorCategory).toBe('PERMANENT');
    expect(status.job.nextRunAt).toBeNull();
  });

  it('enforces stage/overall timeouts, categorizes as TIMEOUT, and cleanly bounds retries', async () => {
    const queue = new DurableDatabaseJobQueue(repo);
    const orchestrator = new JobOrchestrator(repo, queue, {
      ssrfOptions: { resolveDns: false },
      defaultMaxAttempts: 2,
    });

    const { job } = await orchestrator.submitJob({
      userId: userAId,
      targetUrl: 'https://slow.example.com',
      viewports: ['desktop'],
    });

    // Inject deterministic short timeout for test speed
    await prisma.analysisJob.update({
      where: { id: job.id },
      data: { timeoutMs: 120 },
    });

    let abortedSignals = 0;
    const slowBackend: JobExecutionBackend = {
      validateTarget: async () => {},
      inspectPage: (ctx) =>
        new Promise<InspectedPageArtifact>((resolve, reject) => {
          const t = setTimeout(() => {
            resolve({ evidence: {} as any });
          }, 2000);
          ctx.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              abortedSignals += 1;
              reject(ctx.signal.reason);
            },
            { once: true }
          );
        }),
      synthesizeBlueprint: async () => {
        throw new Error('unreachable');
      },
    };

    const processor = new AnalysisJobProcessor(repo, slowBackend, {
      stageTimeoutMs: 100,
      retryBaseDelayMs: 50,
      retryMaxDelayMs: 50,
    });
    const worker = new WorkerRunner(repo, queue, processor, { workerId: 'worker-timeout' });

    const r1 = await worker.runAvailableCycle();
    expect(r1[0].outcome).toBe('RETRIED');
    expect(r1[0].errorCategory).toBe('TIMEOUT');
    expect(abortedSignals).toBe(1);

    await new Promise((r) => setTimeout(r, 80));
    const r2 = await worker.runAvailableCycle();
    expect(r2[0].outcome).toBe('FAILED');
    expect(r2[0].errorCategory).toBe('TIMEOUT');
    expect(abortedSignals).toBe(2);

    const status = await orchestrator.getJobStatus(job.id, userAId);
    expect(status.job.status).toBe('FAILED');
    expect(status.job.errorCategory).toBe('TIMEOUT');
    expect(orchestrationMetrics.snapshot().counters.jobsTimedOut).toBe(2);
  });

  it('prevents simultaneous workers from claiming the same job and handles idempotent completion & zombie fencing', async () => {
    const queue = new DurableDatabaseJobQueue(repo);
    const orchestrator = new JobOrchestrator(repo, queue, {
      ssrfOptions: { resolveDns: false },
    });

    const { job } = await orchestrator.submitJob({
      userId: userAId,
      targetUrl: 'https://concurrent-claim.example.com',
      viewports: ['desktop'],
    });

    let execCount = 0;
    const baseBackend = new DefaultAnalysisBackend({ resolveDns: false });
    const countingBackend: JobExecutionBackend = {
      validateTarget: (ctx) => baseBackend.validateTarget(ctx),
      inspectPage: async (ctx, url, depth, isEntry) => {
        execCount += 1;
        await new Promise((r) => setTimeout(r, 40));
        return baseBackend.inspectPage(ctx, url, depth, isEntry);
      },
      synthesizeBlueprint: (ctx, ev) => baseBackend.synthesizeBlueprint(ctx, ev),
    };

    const worker1 = new WorkerRunner(
      repo,
      queue,
      new AnalysisJobProcessor(repo, countingBackend),
      { workerId: 'worker-1' }
    );
    const worker2 = new WorkerRunner(
      repo,
      queue,
      new AnalysisJobProcessor(repo, countingBackend),
      { workerId: 'worker-2' }
    );

    const [res1, res2] = await Promise.all([
      worker1.runAvailableCycle(),
      worker2.runAvailableCycle(),
    ]);

    const allOutcomes = [...res1, ...res2];
    expect(allOutcomes).toHaveLength(1);
    expect(allOutcomes[0].outcome).toBe('COMPLETED');
    expect(execCount).toBe(1);

    // Duplicate completion delivery must be idempotent without throwing or duplicating events
    const blueprintSpec = await baseBackend.synthesizeBlueprint(
      {
        jobId: job.id,
        userId: userAId,
        workerId: 'worker-1',
        targetUrl: job.targetUrl,
        normalizedDomain: job.normalizedDomain,
        crawlDepth: 1,
        maxPages: 1,
        viewports: ['desktop'],
        attemptCount: 1,
        maxAttempts: 3,
        signal: new AbortController().signal,
        pageTimeoutMs: 5000,
      },
      []
    );
    const dupCompletion = await repo.completeJobIdempotently(
      job.id,
      userAId,
      'worker-1',
      blueprintSpec
    );
    expect(dupCompletion.deduplicated).toBe(true);
    expect(dupCompletion.job.status).toBe('COMPLETED');

    // Zombie worker fencing: if another job is active under worker-B, worker-A is rejected
    const { job: fencedJob } = await orchestrator.submitJob({
      userId: userAId,
      targetUrl: 'https://fenced.example.com',
      viewports: ['desktop'],
    });
    const claimedB = await repo.claimNextQueuedJob('worker-B', 30_000);
    expect(claimedB?.workerId).toBe('worker-B');

    await expect(
      repo.transitionWorkerStage(fencedJob.id, 'zombie-worker-A', 'ANALYZING_AI')
    ).rejects.toThrow(StaleWorkerLeaseError);

    await expect(
      repo.completeJobIdempotently(fencedJob.id, userAId, 'zombie-worker-A', blueprintSpec)
    ).rejects.toThrow(StaleWorkerLeaseError);
  });

  it('recovers interrupted jobs cleanly across full application & worker restarts', async () => {
    const queue1 = new DurableDatabaseJobQueue(repo);
    const orchestrator1 = new JobOrchestrator(repo, queue1, {
      ssrfOptions: { resolveDns: false },
    });

    const { job: queuedBeforeRestart } = await orchestrator1.submitJob({
      userId: userAId,
      targetUrl: 'https://persist-queued.example.com',
      viewports: ['desktop'],
    });
    const { job: interruptedBeforeRestart } = await orchestrator1.submitJob({
      userId: userAId,
      targetUrl: 'https://crashed-mid-job.example.com',
      viewports: ['desktop'],
    });

    // Simulate worker-dead claiming interruptedBeforeRestart and crashing before finishing
    const deadClaim = await repo.claimNextQueuedJob('worker-crashed', 1000);
    // Oldest queuedBeforeRestart gets claimed first
    expect(deadClaim?.id).toBe(queuedBeforeRestart.id);
    const deadClaim2 = await repo.claimNextQueuedJob('worker-crashed', 1000);
    expect(deadClaim2?.id).toBe(interruptedBeforeRestart.id);

    // Move first job back via graceful lease release, and expire second job's lease as a crash
    await repo.releaseWorkerLease(queuedBeforeRestart.id, 'worker-crashed');
    await prisma.analysisJob.update({
      where: { id: interruptedBeforeRestart.id },
      data: { leaseExpiresAt: new Date(Date.now() - 30_000) },
    });

    // Simulate full process restart by instantiating a brand new PrismaClient + repo + WorkerRunner
    const restartedPrisma = new PrismaClient({ datasources: { db: { url: dbUrl } } });
    await restartedPrisma.$connect();
    await restartedPrisma.$executeRawUnsafe('PRAGMA foreign_keys = ON;');

    try {
      const restartedRepo = new PrismaAnalysisRepository(restartedPrisma);
      const restartedQueue = new DurableDatabaseJobQueue(restartedRepo);
      const restartedOrchestrator = new JobOrchestrator(restartedRepo, restartedQueue, {
        ssrfOptions: { resolveDns: false },
      });

      const restartedWorker = new WorkerRunner(
        restartedRepo,
        restartedQueue,
        new AnalysisJobProcessor(restartedRepo, new DefaultAnalysisBackend({ resolveDns: false })),
        {
          workerId: 'worker-restarted',
          concurrency: 2,
          retryBaseDelayMs: 0,
          pollIntervalMs: 50,
        }
      );

      // On start(), worker recovers stale job and executes both queued & recovered jobs
      await restartedWorker.start();

      // Wait briefly until both complete
      const waitDeadline = Date.now() + 5000;
      while (Date.now() < waitDeadline) {
        const [s1, s2] = await Promise.all([
          restartedOrchestrator.getJobStatus(queuedBeforeRestart.id, userAId),
          restartedOrchestrator.getJobStatus(interruptedBeforeRestart.id, userAId),
        ]);
        if (s1.job.status === 'COMPLETED' && s2.job.status === 'COMPLETED') {
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      await restartedWorker.stop(2000);

      const [final1, final2] = await Promise.all([
        restartedOrchestrator.getJobStatus(queuedBeforeRestart.id, userAId),
        restartedOrchestrator.getJobStatus(interruptedBeforeRestart.id, userAId),
      ]);

      expect(final1.job.status).toBe('COMPLETED');
      expect(final2.job.status).toBe('COMPLETED');
      expect(
        final2.recentEvents.some((e) => e.eventType === 'STALE_RECOVERED')
      ).toBe(true);
    } finally {
      await restartedPrisma.$disconnect();
    }
  });

  it('supports cancellation while queued or active and prevents cancelled jobs from completing', async () => {
    const queue = new DurableDatabaseJobQueue(repo);
    const orchestrator = new JobOrchestrator(repo, queue, {
      ssrfOptions: { resolveDns: false },
    });

    const { job: activeJob } = await orchestrator.submitJob({
      userId: userAId,
      targetUrl: 'https://cancel-active.example.com',
      viewports: ['desktop'],
    });

    const baseBackend = new DefaultAnalysisBackend({ resolveDns: false });
    let inspectStartedResolve!: () => void;
    const inspectStarted = new Promise<void>((r) => {
      inspectStartedResolve = r;
    });

    const cancellableBackend: JobExecutionBackend = {
      validateTarget: async () => {},
      inspectPage: async (ctx, url, depth, isEntry) => {
        inspectStartedResolve();
        // Hold until heartbeat detects cancellation or timeout
        await new Promise((r) => setTimeout(r, 400));
        return baseBackend.inspectPage(ctx, url, depth, isEntry);
      },
      synthesizeBlueprint: (ctx, ev) => baseBackend.synthesizeBlueprint(ctx, ev),
    };

    const processor = new AnalysisJobProcessor(repo, cancellableBackend, {
      leaseDurationMs: 5_000,
      heartbeatIntervalMs: 40,
    });
    const worker = new WorkerRunner(repo, queue, processor, { workerId: 'worker-cancel' });

    const runPromise = worker.runAvailableCycle();
    await inspectStarted;

    // Owner cancels while worker is mid-execution
    const cancelled = await orchestrator.cancelJob(
      activeJob.id,
      userAId,
      'User stopped long inspection'
    );
    expect(cancelled.status).toBe('CANCELLED');

    const outcomes = await runPromise;
    expect(outcomes[0].outcome).toBe('CANCELLED');

    const snap = await orchestrator.getJobStatus(activeJob.id, userAId);
    expect(snap.job.status).toBe('CANCELLED');
    expect(snap.job.cancellationReason).toBe('User stopped long inspection');

    // Cross-user cancellation fails with 404 NotFoundError
    await expect(orchestrator.cancelJob(activeJob.id, userBId)).rejects.toThrow(NotFoundError);

    // Cancelling a COMPLETED job throws InvalidStateTransitionError (409)
    const { job: completedJob } = await orchestrator.submitJob({
      userId: userAId,
      targetUrl: 'https://done-already.example.com',
      viewports: ['desktop'],
    });
    const quickWorker = new WorkerRunner(
      repo,
      queue,
      new AnalysisJobProcessor(repo, baseBackend),
      { workerId: 'worker-done' }
    );
    await quickWorker.runAvailableCycle();
    await expect(orchestrator.cancelJob(completedJob.id, userAId)).rejects.toThrow(
      InvalidStateTransitionError
    );
  });

  it('enforces worker concurrency caps, per-user fair scheduling, and per-user quotas', async () => {
    const queue = new DurableDatabaseJobQueue(repo);
    const orchestrator = new JobOrchestrator(repo, queue, {
      ssrfOptions: { resolveDns: false },
      quotaPolicy: {
        maxConcurrentRunning: 1,
        maxActiveJobs: 3,
        maxDailyJobs: 5,
      },
    });

    // Submit 3 jobs for User A (reaches active quota of 3) and 1 for User B
    const a1 = await orchestrator.submitJob({
      userId: userAId,
      targetUrl: 'https://a1.example.com',
      viewports: ['desktop'],
    });
    await orchestrator.submitJob({
      userId: userAId,
      targetUrl: 'https://a2.example.com',
      viewports: ['desktop'],
    });
    await orchestrator.submitJob({
      userId: userAId,
      targetUrl: 'https://a3.example.com',
      viewports: ['desktop'],
      idempotencyKey: 'a3-idem',
    });

    // 4th new job for User A hits MAX_ACTIVE_JOBS_PER_USER (429 QuotaExceededError)
    await expect(
      orchestrator.submitJob({
        userId: userAId,
        targetUrl: 'https://a4.example.com',
      })
    ).rejects.toThrow(QuotaExceededError);

    // Idempotent replay of a3-idem STILL succeeds cleanly even at quota max!
    const replay = await orchestrator.submitJob({
      userId: userAId,
      targetUrl: 'https://a3.example.com',
      idempotencyKey: 'a3-idem',
    });
    expect(replay.deduplicated).toBe(true);

    // User B has independent quota & fair-queue slot
    const b1 = await orchestrator.submitJob({
      userId: userBId,
      targetUrl: 'https://b1.example.com',
      viewports: ['desktop'],
    });

    // Worker with concurrency=2 and maxConcurrentPerUser=1:
    // Should claim a1 (User A) AND skip a2/a3 to fairly claim b1 (User B)!
    let maxObservedConcurrent = 0;
    let currentConcurrent = 0;
    const claimedUserByJob: Array<{ jobId: string; userId: string }> = [];
    const baseBackend = new DefaultAnalysisBackend({ resolveDns: false });
    const concurrentTrackingBackend: JobExecutionBackend = {
      validateTarget: async () => {},
      inspectPage: async (ctx, url, depth, isEntry) => {
        currentConcurrent += 1;
        maxObservedConcurrent = Math.max(maxObservedConcurrent, currentConcurrent);
        claimedUserByJob.push({ jobId: ctx.jobId, userId: ctx.userId });
        await new Promise((r) => setTimeout(r, 50));
        currentConcurrent -= 1;
        return baseBackend.inspectPage(ctx, url, depth, isEntry);
      },
      synthesizeBlueprint: (ctx, ev) => baseBackend.synthesizeBlueprint(ctx, ev),
    };

    const fairWorker = new WorkerRunner(
      repo,
      queue,
      new AnalysisJobProcessor(repo, concurrentTrackingBackend),
      {
        workerId: 'worker-fair',
        concurrency: 2,
        maxConcurrentPerUser: 1,
      }
    );

    const firstBatch = await fairWorker.runAvailableCycle();
    expect(firstBatch).toHaveLength(2);
    expect(maxObservedConcurrent).toBeLessThanOrEqual(2);
    expect(claimedUserByJob.map((c) => c.jobId).sort()).toEqual(
      [a1.job.id, b1.job.id].sort()
    );
  });
});
