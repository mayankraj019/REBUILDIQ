import { NextRequest } from 'next/server';
import { createSupabaseRouteClient } from '@/lib/supabase/route';
import {
  AuthError,
  NotFoundError,
  buildAuthOrNotFoundResponse,
  requireAuth,
} from '@/lib/auth/middleware';
import { isValidUuid } from '@/lib/auth/schemas';
import { SupabaseAnalysisRepository } from '@/lib/db/repositories/supabase-analysis-repository';
import { DurableDatabaseJobQueue, JobOrchestrator } from '@/lib/jobs';
import { apiSuccess, apiError } from '@/lib/api/response';
import { logger } from '@/lib/logger';

const log = logger.forContext('JobStatusApi');

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await requireAuth(request);
    const { id } = await context.params;

    if (!isValidUuid(id)) {
      throw new NotFoundError('Analysis job not found');
    }

    const afterParam = request.nextUrl.searchParams.get('after');
    if (afterParam && Number.isNaN(Date.parse(afterParam))) {
      return apiError('VALIDATION_FAILED', 'Invalid "after" timestamp cursor', 400);
    }

    const { supabase, applyAuthResponseHeaders } = createSupabaseRouteClient(request);
    const repo = new SupabaseAnalysisRepository(supabase);
    const queue = new DurableDatabaseJobQueue(repo);
    const orchestrator = new JobOrchestrator(repo, queue);

    const statusPayload = await orchestrator.getJobStatus(id, auth.user.id, afterParam);
    const response = apiSuccess(statusPayload);
    response.headers.set(
      'Cache-Control',
      'private, no-cache, no-store, must-revalidate, max-age=0'
    );
    return applyAuthResponseHeaders(response);
  } catch (error) {
    if (error instanceof AuthError || error instanceof NotFoundError) {
      return buildAuthOrNotFoundResponse(error, request);
    }

    log.error('Get job status error', error);
    return apiError('INTERNAL_SERVER_ERROR', 'Unable to retrieve analysis job status', 500);
  }
}
