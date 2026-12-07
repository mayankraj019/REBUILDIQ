import { AppError, SSRFError, ValidationError } from '@/lib/errors';
import { InvalidStateTransitionError } from '@/lib/db/state-machine';

export const FAILURE_CATEGORIES = [
  'TRANSIENT',
  'PERMANENT',
  'TIMEOUT',
  'CANCELLED',
  'INTERNAL',
] as const;

export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

export interface ClassifiedFailure {
  category: FailureCategory;
  code: string;
  message: string;
  retryable: boolean;
}

export class CategorizedJobError extends AppError {
  readonly category: FailureCategory;
  readonly retryable: boolean;

  constructor(
    message: string,
    code: string,
    category: FailureCategory,
    retryable: boolean,
    statusCode = 500,
    details?: unknown
  ) {
    super(message, code, statusCode, details);
    this.category = category;
    this.retryable = retryable;
  }
}

export class JobTimeoutError extends CategorizedJobError {
  constructor(message = 'Analysis job exceeded maximum allowed execution time', code = 'JOB_TIMEOUT') {
    super(message, code, 'TIMEOUT', true, 504);
  }
}

export class StaleWorkerLeaseError extends AppError {
  constructor(jobId: string, workerId: string) {
    super(
      `Worker ${workerId} lost lease ownership for job ${jobId}`,
      'STALE_WORKER_LEASE',
      409,
      { jobId, workerId }
    );
  }
}

export class JobCancelledError extends CategorizedJobError {
  constructor(message = 'Analysis job was cancelled') {
    super(message, 'JOB_CANCELLED', 'CANCELLED', false, 409);
  }
}

export class QuotaExceededError extends AppError {
  readonly retryAfterSeconds: number;

  constructor(
    message: string,
    details?: Record<string, unknown>,
    retryAfterSeconds = 60
  ) {
    super(message, 'QUOTA_EXCEEDED', 429, details);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

const TRANSIENT_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'BROWSER_CRASH',
  'AI_RATE_LIMIT',
  'UPSTREAM_5XX',
  'NETWORK_ERROR',
  'WORKER_LEASE_EXPIRED',
]);

const TIMEOUT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'JOB_TIMEOUT',
  'STAGE_TIMEOUT',
  'PAGE_NAVIGATION_TIMEOUT',
  'DNS_TIMEOUT',
  'AI_TIMEOUT',
]);

const PERMANENT_ERROR_CODES = new Set([
  'SSRF_VIOLATION',
  'SSRF_BLOCKED',
  'VALIDATION_FAILED',
  'INVALID_URL',
  'DNS_NXDOMAIN',
  'ENOTFOUND',
  'HTTP_4XX',
  'TARGET_NOT_FOUND',
  'TARGET_FORBIDDEN',
  'UNSUPPORTED_CONTENT_TYPE',
  'QUOTA_EXCEEDED',
]);

/**
 * Classifies any thrown error into a deterministic orchestration failure category.
 * Guarantees permanent errors are NEVER retried while transient/timeout errors remain bounded.
 */
export function classifyJobError(error: unknown): ClassifiedFailure {
  if (error instanceof CategorizedJobError) {
    return {
      category: error.category,
      code: error.code,
      message: error.message,
      retryable: error.retryable && error.category !== 'PERMANENT' && error.category !== 'CANCELLED',
    };
  }

  if (error instanceof SSRFError) {
    return {
      category: 'PERMANENT',
      code: 'SSRF_VIOLATION',
      message: error.message,
      retryable: false,
    };
  }

  if (error instanceof ValidationError || error instanceof InvalidStateTransitionError) {
    return {
      category: 'PERMANENT',
      code: error.code,
      message: error.message,
      retryable: false,
    };
  }

  const errObj = error as {
    code?: string;
    name?: string;
    message?: string;
    status?: number;
    statusCode?: number;
  } | null;

  const rawCode = typeof errObj?.code === 'string' ? errObj.code.toUpperCase() : '';
  const message =
    error instanceof Error
      ? error.message
      : typeof errObj?.message === 'string'
      ? errObj.message
      : 'Unexpected job execution failure';

  if (errObj?.name === 'AbortError' || rawCode === 'ABORT_ERR') {
    if (/cancel/i.test(message)) {
      return {
        category: 'CANCELLED',
        code: 'JOB_CANCELLED',
        message,
        retryable: false,
      };
    }
    return {
      category: 'TIMEOUT',
      code: 'STAGE_TIMEOUT',
      message,
      retryable: true,
    };
  }

  if (TIMEOUT_ERROR_CODES.has(rawCode) || /timed?\s*out/i.test(message)) {
    return {
      category: 'TIMEOUT',
      code: rawCode || 'JOB_TIMEOUT',
      message,
      retryable: true,
    };
  }

  if (PERMANENT_ERROR_CODES.has(rawCode)) {
    return {
      category: 'PERMANENT',
      code: rawCode,
      message,
      retryable: false,
    };
  }

  const httpStatus = errObj?.status ?? errObj?.statusCode;
  if (typeof httpStatus === 'number') {
    if (httpStatus === 429 || (httpStatus >= 500 && httpStatus <= 599)) {
      return {
        category: 'TRANSIENT',
        code: httpStatus === 429 ? 'AI_RATE_LIMIT' : 'UPSTREAM_5XX',
        message,
        retryable: true,
      };
    }
    if (httpStatus >= 400 && httpStatus < 500) {
      return {
        category: 'PERMANENT',
        code: `HTTP_${httpStatus}`,
        message,
        retryable: false,
      };
    }
  }

  if (TRANSIENT_ERROR_CODES.has(rawCode)) {
    return {
      category: 'TRANSIENT',
      code: rawCode,
      message,
      retryable: true,
    };
  }

  return {
    category: 'INTERNAL',
    code: rawCode || 'INTERNAL_ERROR',
    message,
    retryable: false,
  };
}

export interface RetryBackoffOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
  randomFn?: () => number;
}

/**
 * Computes bounded exponential backoff with optional jitter:
 * delay = min(maxDelayMs, baseDelayMs * 2^(attemptNumber - 1) + jitter)
 */
export function computeRetryBackoffMs(
  attemptNumber: number,
  options: RetryBackoffOptions = {}
): number {
  const baseDelayMs = Math.max(50, options.baseDelayMs ?? 2000);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 60_000);
  const jitterRatio = Math.min(Math.max(options.jitterRatio ?? 0.15, 0), 0.5);
  const randomFn = options.randomFn ?? Math.random;

  const exponent = Math.max(0, attemptNumber - 1);
  const exponential = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, exponent));
  const jitter = Math.floor(exponential * jitterRatio * randomFn());
  return Math.min(maxDelayMs, exponential + jitter);
}
