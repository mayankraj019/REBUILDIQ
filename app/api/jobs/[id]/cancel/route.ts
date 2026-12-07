import { NextRequest } from 'next/server';
import { createSupabaseRouteClient } from '@/lib/supabase/route';
import {
  AuthError,
  NotFoundError,
  buildAuthOrNotFoundResponse,
  requireAuth,
} from '@/lib/auth/middleware';
import { CancelJobInputSchema, isValidUuid } from '@/lib/auth/schemas';
import { InvalidStateTransitionError } from '@/lib/db/state-machine';
import { SupabaseAnalysisRepository } from '@/lib/db/repositories/supabase-analysis-repository';
import { DurableDatabaseJobQueue, JobOrchestrator } from '@/lib/jobs';
import {
  RATE_LIMIT_POLICIES,
  attachRateLimitHeaders,
  evaluateRateLimits,
  extractClientIp,
  rateLimitExceededResponse,
} from '@/lib/security/rate-limit';
import { apiSuccess, apiError } from '@/lib/api/response';
import { logger } from '@/lib/logger';

const log = logger.forContext('JobCancelApi');

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await requireAuth(request);
    const clientIp = extractClientIp(request);
    const rateCheck = evaluateRateLimits([
      { policy: RATE_LIMIT_POLICIES.JOBS_WRITE, identifier: `${auth.user.id}:${clientIp}` },
    ]);
    if (!rateCheck.allowed) {
      return rateLimitExceededResponse(rateCheck);
    }

    const { id } = await context.params;
    if (!isValidUuid(id)) {
      throw new NotFoundError('Analysis job not found');
    }

    const body = await request.json().catch(() => ({}));
    const parsed = CancelJobInputSchema.safeParse(body);
    if (!parsed.success) {
      return apiError(
        'VALIDATION_FAILED',
        'Invalid cancellation request payload',
        400,
        parsed.error.flatten().fieldErrors
      );
    }

    const reason = parsed.data?.reason || 'Cancelled by owner';
    const { supabase, applyAuthResponseHeaders } = createSupabaseRouteClient(request);
    const repo = new SupabaseAnalysisRepository(supabase);
    const queue = new DurableDatabaseJobQueue(repo);
    const orchestrator = new JobOrchestrator(repo, queue);

    const cancelledJob = await orchestrator.cancelJob(id, auth.user.id, reason);

    const response = apiSuccess({
      job: cancelledJob,
      cancelled: true,
    });
    response.headers.set('Cache-Control', 'private, no-store');
    attachRateLimitHeaders(response, rateCheck);
    return applyAuthResponseHeaders(response);
  } catch (error) {
    if (error instanceof AuthError || error instanceof NotFoundError) {
      return buildAuthOrNotFoundResponse(error, request);
    }
    if (error instanceof InvalidStateTransitionError) {
      return apiError(error.code, error.message, error.statusCode, error.details);
    }

    log.error('Cancel analysis job error', error);
    return apiError('INTERNAL_SERVER_ERROR', 'Unable to cancel analysis job', 500);
  }
}
