import { NextRequest } from 'next/server';
import { createSupabaseRouteClient } from '@/lib/supabase/route';
import {
  AuthError,
  buildAuthOrNotFoundResponse,
  requireAuth,
} from '@/lib/auth/middleware';
import {
  CreateJobInputSchema,
  findForbiddenClientOwnershipFields,
} from '@/lib/auth/schemas';
import { getUserAnalysisJobs } from '@/lib/analysis/loader';
import { SupabaseAnalysisRepository } from '@/lib/db/repositories/supabase-analysis-repository';
import {
  CategorizedJobError,
  DurableDatabaseJobQueue,
  JobOrchestrator,
  QuotaExceededError,
} from '@/lib/jobs';
import { SSRFError, ValidationError } from '@/lib/errors';
import {
  RATE_LIMIT_POLICIES,
  attachRateLimitHeaders,
  evaluateRateLimits,
  extractClientIp,
  rateLimitExceededResponse,
} from '@/lib/security/rate-limit';
import { apiSuccess, apiError } from '@/lib/api/response';
import { logger } from '@/lib/logger';

const log = logger.forContext('JobsCollection');

export async function GET(request: NextRequest) {
  try {
    const auth = await requireAuth(request);

    const requestedUserId =
      request.nextUrl.searchParams.get('userId') ||
      request.nextUrl.searchParams.get('user_id');
    if (requestedUserId && requestedUserId !== auth.user.id) {
      return apiError(
        'FORBIDDEN',
        'Cross-tenant query parameter is forbidden. Analyses are scoped to your authenticated account.',
        403
      );
    }

    const { supabase, applyAuthResponseHeaders } = createSupabaseRouteClient(request);
    const jobs = await getUserAnalysisJobs(auth.user.id, supabase);

    const response = apiSuccess({ jobs });
    response.headers.set('Cache-Control', 'private, no-cache, no-store, must-revalidate, max-age=0');
    return applyAuthResponseHeaders(response);
  } catch (error) {
    if (error instanceof AuthError) {
      return buildAuthOrNotFoundResponse(error, request);
    }

    log.error('List analysis jobs error', error);
    return apiError('INTERNAL_SERVER_ERROR', 'Unable to load analysis jobs', 500);
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuth(request);

    const clientIp = extractClientIp(request);
    const rateCheck = evaluateRateLimits([
      { policy: RATE_LIMIT_POLICIES.JOBS_WRITE, identifier: `${auth.user.id}:${clientIp}` },
    ]);
    if (!rateCheck.allowed) {
      return rateLimitExceededResponse(rateCheck);
    }

    const body = await request.json().catch(() => null);
    const spoofed = findForbiddenClientOwnershipFields(body);
    if (spoofed.length > 0) {
      return apiError(
        'FORBIDDEN',
        'Client-supplied ownership fields are not permitted',
        403
      );
    }

    const headerIdemKey = request.headers.get('idempotency-key')?.trim() || undefined;
    const candidatePayload =
      body && typeof body === 'object' && !Array.isArray(body)
        ? {
            ...body,
            idempotencyKey:
              typeof (body as Record<string, unknown>).idempotencyKey === 'string'
                ? (body as Record<string, unknown>).idempotencyKey
                : headerIdemKey,
          }
        : body;

    const parsed = CreateJobInputSchema.safeParse(candidatePayload);
    if (!parsed.success) {
      return apiError(
        'VALIDATION_FAILED',
        'Invalid analysis submission parameters',
        400,
        parsed.error.flatten().fieldErrors
      );
    }

    const { supabase, applyAuthResponseHeaders } = createSupabaseRouteClient(request);
    const repo = new SupabaseAnalysisRepository(supabase);
    const queue = new DurableDatabaseJobQueue(repo);
    const orchestrator = new JobOrchestrator(repo, queue);

    const result = await orchestrator.submitJob({
      userId: auth.user.id,
      targetUrl: parsed.data.targetUrl,
      crawlDepth: parsed.data.crawlDepth,
      viewports: parsed.data.viewports,
      idempotencyKey: parsed.data.idempotencyKey,
      timeoutMs: parsed.data.timeoutMs,
    });

    const response = apiSuccess(
      {
        job: result.job,
        deduplicated: result.deduplicated,
        queue: {
          status: result.job.status,
          pollAfterMs: result.pollAfterMs,
          statusUrl: `/api/jobs/${result.job.id}/status`,
          pollingStrategy: 'adaptive-http-polling',
        },
      },
      result.deduplicated ? 200 : 201
    );
    response.headers.set('Cache-Control', 'private, no-store');
    attachRateLimitHeaders(response, rateCheck);
    return applyAuthResponseHeaders(response);
  } catch (error) {
    if (error instanceof AuthError) {
      return buildAuthOrNotFoundResponse(error, request);
    }
    if (error instanceof QuotaExceededError) {
      const res = apiError(error.code, error.message, 429, error.details);
      res.headers.set('Retry-After', String(error.retryAfterSeconds));
      return res;
    }
    if (error instanceof SSRFError || error instanceof ValidationError) {
      return apiError(error.code, error.message, error.statusCode, error.details);
    }
    if (error instanceof CategorizedJobError) {
      return apiError(error.code, error.message, error.statusCode, {
        category: error.category,
        retryable: error.retryable,
      });
    }

    log.error('Create analysis job error', error);
    return apiError('INTERNAL_SERVER_ERROR', 'Unable to enqueue analysis job', 500);
  }
}
