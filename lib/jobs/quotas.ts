import type { ViewportPreset } from '@/lib/analysis/types';
import { QuotaExceededError } from './errors';

export interface UserQuotaPolicy {
  maxConcurrentRunning: number;
  maxActiveJobs: number;
  maxDailyJobs: number;
}

export interface UserQuotaUsage {
  activeJobs: number;
  runningJobs: number;
  dailyJobs: number;
}

export interface JobResourceLimits {
  maxCrawlDepth: number;
  maxPagesPerJob: number;
  minTimeoutMs: number;
  maxTimeoutMs: number;
  defaultTimeoutMs: number;
  pageTimeoutMs: number;
}

export interface ClampedJobSpec {
  crawlDepth: number;
  maxPages: number;
  viewports: ViewportPreset[];
  timeoutMs: number;
}

function parseIntEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export function getQuotaPolicyFromEnv(): UserQuotaPolicy {
  return {
    maxConcurrentRunning: parseIntEnv('MAX_CONCURRENT_JOBS_PER_USER', 2, 1, 10),
    maxActiveJobs: parseIntEnv('MAX_ACTIVE_JOBS_PER_USER', 5, 1, 50),
    maxDailyJobs: parseIntEnv('MAX_JOBS_PER_USER_PER_DAY', 25, 1, 500),
  };
}

export function getResourceLimitsFromEnv(): JobResourceLimits {
  const maxJobTimeout = parseIntEnv('BROWSER_JOB_TIMEOUT_MS', 180_000, 5_000, 600_000);
  return {
    maxCrawlDepth: parseIntEnv('MAX_CRAWL_DEPTH', 3, 1, 5),
    maxPagesPerJob: parseIntEnv('MAX_PAGES_PER_JOB', 5, 1, 10),
    minTimeoutMs: 5_000,
    maxTimeoutMs: maxJobTimeout,
    defaultTimeoutMs: maxJobTimeout,
    pageTimeoutMs: parseIntEnv('BROWSER_PAGE_TIMEOUT_MS', 30_000, 2_000, 120_000),
  };
}

/**
 * Enforces strict server-side per-job resource bounds regardless of client payload.
 */
export function clampJobResourceLimits(
  input: {
    crawlDepth?: number;
    viewports?: ViewportPreset[];
    timeoutMs?: number;
  },
  limits: JobResourceLimits = getResourceLimitsFromEnv()
): ClampedJobSpec {
  const requestedDepth = input.crawlDepth ?? 1;
  const crawlDepth = Math.max(1, Math.min(requestedDepth, limits.maxCrawlDepth));

  const uniqueViewports = Array.from(
    new Set<ViewportPreset>(input.viewports && input.viewports.length > 0 ? input.viewports : ['desktop'])
  ).slice(0, 3);

  const requestedTimeout = input.timeoutMs ?? limits.defaultTimeoutMs;
  const timeoutMs = Math.max(limits.minTimeoutMs, Math.min(requestedTimeout, limits.maxTimeoutMs));

  const maxPages = crawlDepth === 1 ? 1 : limits.maxPagesPerJob;

  return {
    crawlDepth,
    maxPages,
    viewports: uniqueViewports,
    timeoutMs,
  };
}

/**
 * Verifies active-queue and rolling 24h per-user quotas before persisting a new job.
 */
export function assertWithinUserQuotas(
  usage: UserQuotaUsage,
  policy: UserQuotaPolicy = getQuotaPolicyFromEnv()
): void {
  if (usage.activeJobs >= policy.maxActiveJobs) {
    throw new QuotaExceededError(
      `Active analysis quota reached (${usage.activeJobs}/${policy.maxActiveJobs} queued or running jobs). Wait for a job to finish or cancel one before submitting another.`,
      {
        quotaType: 'MAX_ACTIVE_JOBS_PER_USER',
        current: usage.activeJobs,
        limit: policy.maxActiveJobs,
      },
      30
    );
  }

  if (usage.dailyJobs >= policy.maxDailyJobs) {
    throw new QuotaExceededError(
      `Daily analysis quota reached (${usage.dailyJobs}/${policy.maxDailyJobs} jobs in the past 24 hours).`,
      {
        quotaType: 'MAX_JOBS_PER_USER_PER_DAY',
        current: usage.dailyJobs,
        limit: policy.maxDailyJobs,
      },
      3600
    );
  }
}
