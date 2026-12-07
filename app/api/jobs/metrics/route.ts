import { NextRequest } from 'next/server';
import { createSupabaseRouteClient } from '@/lib/supabase/route';
import {
  AuthError,
  buildAuthOrNotFoundResponse,
  requireAuth,
} from '@/lib/auth/middleware';
import { SupabaseAnalysisRepository } from '@/lib/db/repositories/supabase-analysis-repository';
import { DurableDatabaseJobQueue, JobOrchestrator } from '@/lib/jobs';
import { apiSuccess, apiError } from '@/lib/api/response';
import { logger } from '@/lib/logger';

const log = logger.forContext('JobMetricsApi');

export async function GET(request: NextRequest) {
  try {
    const auth = await requireAuth(request);
    const { supabase, applyAuthResponseHeaders } = createSupabaseRouteClient(request);

    const repo = new SupabaseAnalysisRepository(supabase);
    const queue = new DurableDatabaseJobQueue(repo);
    const orchestrator = new JobOrchestrator(repo, queue);

    const metrics = await orchestrator.getOperationalMetrics(auth.user.id);
    const response = apiSuccess(metrics);
    response.headers.set(
      'Cache-Control',
      'private, no-cache, no-store, must-revalidate, max-age=0'
    );
    return applyAuthResponseHeaders(response);
  } catch (error) {
    if (error instanceof AuthError) {
      return buildAuthOrNotFoundResponse(error, request);
    }

    log.error('Fetch job metrics error', error);
    return apiError('INTERNAL_SERVER_ERROR', 'Unable to retrieve orchestration metrics', 500);
  }
}
