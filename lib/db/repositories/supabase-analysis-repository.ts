import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@/lib/supabase/database.types';
import { NotFoundError } from '@/lib/auth/middleware';
import { ValidationError, ConflictError } from '@/lib/errors';
import {
  ACTIVE_RUNNING_STATUSES,
  TERMINAL_JOB_STATUSES,
  assertSafeObjectStorageKey,
  assertValidJobTransition,
  normalizeDomainFromUrl,
  normalizePageUrl,
  sha256Hex,
  type DurableJobStatus,
} from '@/lib/db/state-machine';
import {
  JobCancelledError,
  StaleWorkerLeaseError,
  computeRetryBackoffMs,
  type ClassifiedFailure,
  type FailureCategory,
} from '@/lib/jobs/errors';
import {
  buildProgressSnapshot,
  calculateTotalWorkUnits,
  computeRealProgressPercent,
  defaultStageLabelForStatus,
} from '@/lib/jobs/progress';
import type { UserQuotaUsage } from '@/lib/jobs/quotas';
import type {
  ClaimJobOptions,
  CreateAnalysisJobInput,
  DeletedJobStorageCleanup,
  FailureResolutionResult,
  HandleFailureOptions,
  HeartbeatResult,
  JobOrchestrationRepository,
  JobStatusSnapshot,
  JobStatusTransitionOptions,
  QueueDepthCounts,
  RecordExportInput,
  RecordPageEvidenceInput,
  RecoverStaleJobsOptions,
  RecoverStaleJobsSummary,
  RetentionPurgeSummary,
  SaveAnalysisAndBlueprintInput,
  UpsertDiscoveredPageInput,
  WorkerProgressUpdate,
} from '@/lib/db/types';

type AnalysisJobRow = Database['public']['Tables']['analysis_jobs']['Row'];
type PostgrestErrorLike = { message: string; code?: string } | null | undefined;

function isMissingRelationError(error: PostgrestErrorLike): boolean {
  if (!error) return false;
  return (
    error.code === '42P01' ||
    error.code === 'PGRST205' ||
    error.code === 'PGRST200'
  );
}

function assertSupabaseData<T>(
  data: T | null,
  error: PostgrestErrorLike,
  context: string
): T {
  if (error) {
    throw new Error(`${context}: ${error.message}`);
  }
  if (data === null) {
    throw new Error(`${context}: unexpected empty response`);
  }
  return data;
}

function toJsonValue(value: unknown): Json {
  return value as Json;
}

/**
 * RLS-aware Supabase Data-Access Repository implementing RebuildIQ's full domain model.
 * Uses authenticated user-scoped clients for tenant operations and service-role clients
 * for background worker lease claiming, stale recovery, and retention sweeps.
 */
export class SupabaseAnalysisRepository implements JobOrchestrationRepository {
  constructor(private readonly supabase: SupabaseClient<Database>) {}

  private async verifyJobOwnership(
    jobId: string,
    userId: string
  ): Promise<AnalysisJobRow> {
    const { data, error } = await this.supabase
      .from('analysis_jobs')
      .select('*')
      .eq('id', jobId)
      .eq('user_id', userId)
      .maybeSingle();

    if (error || !data) {
      throw new NotFoundError('Analysis job not found');
    }

    return data;
  }

  private async recordJobEventSafe(
    entry: Database['public']['Tables']['job_events']['Insert']
  ): Promise<void> {
    const { error } = await this.supabase.from('job_events').insert(entry);
    if (error && !isMissingRelationError(error)) {
      if (error.code === '23505') return;
      throw new Error(`Failed to record job event: ${error.message}`);
    }
  }

  private async recordAuditLogSafe(
    entry: Database['public']['Tables']['job_audit_logs']['Insert']
  ): Promise<void> {
    const { error } = await this.supabase.from('job_audit_logs').insert(entry);
    if (error && !isMissingRelationError(error)) {
      throw new Error(`Failed to record audit log: ${error.message}`);
    }
  }

  async createJob(
    input: CreateAnalysisJobInput
  ): Promise<{ job: AnalysisJobRow; deduplicated: boolean }> {
    const normalizedDomain = normalizeDomainFromUrl(input.targetUrl);
    const normalizedEntryUrl = normalizePageUrl(input.targetUrl);
    const initialStatus = input.initialStatus ?? 'QUEUED';
    const crawlDepth = input.crawlDepth ?? 1;
    const viewports = input.viewports ?? ['desktop', 'tablet', 'mobile'];
    const retentionDays = input.retentionDays ?? 90;
    const timeoutMs = input.timeoutMs ?? 180_000;
    const totalUnits = input.initialTotalUnits ?? calculateTotalWorkUnits(1, viewports.length);
    const completedUnits =
      input.initialCompletedUnits ?? (initialStatus === 'QUEUED' ? 1 : 0);
    const progressPercent = computeRealProgressPercent(
      completedUnits,
      totalUnits,
      initialStatus
    );
    const stageLabel = input.currentStageLabel ?? defaultStageLabelForStatus(initialStatus);
    const now = new Date();
    const nowIso = now.toISOString();
    const expiresAt = new Date(
      now.getTime() + retentionDays * 24 * 60 * 60 * 1000
    ).toISOString();

    if (input.idempotencyKey) {
      const { data: existing } = await this.supabase
        .from('analysis_jobs')
        .select('*')
        .eq('user_id', input.userId)
        .eq('idempotency_key', input.idempotencyKey)
        .maybeSingle();

      if (existing) {
        return { job: existing, deduplicated: true };
      }
    }

    const { data, error } = await this.supabase
      .from('analysis_jobs')
      .insert({
        user_id: input.userId,
        target_url: input.targetUrl,
        normalized_domain: normalizedDomain,
        status: initialStatus,
        progress_percent: progressPercent,
        progress_completed_units: completedUnits,
        progress_total_units: totalUnits,
        current_stage_label: stageLabel,
        crawl_depth: crawlDepth,
        viewports_config: toJsonValue(viewports),
        idempotency_key: input.idempotencyKey ?? null,
        max_attempts: input.maxAttempts ?? 3,
        timeout_ms: timeoutMs,
        queued_at: initialStatus === 'QUEUED' ? nowIso : null,
        next_run_at: initialStatus === 'QUEUED' ? nowIso : null,
        expires_at: expiresAt,
      })
      .select('*')
      .single();

    if (error?.code === '23505' && input.idempotencyKey) {
      const { data: existing } = await this.supabase
        .from('analysis_jobs')
        .select('*')
        .eq('user_id', input.userId)
        .eq('idempotency_key', input.idempotencyKey)
        .maybeSingle();

      if (existing) {
        return { job: existing, deduplicated: true };
      }
    }

    const createdJob = assertSupabaseData(data, error, 'Failed to create analysis job');

    const { error: pageErr } = await this.supabase.from('discovered_pages').upsert(
      {
        job_id: createdJob.id,
        url: input.targetUrl,
        normalized_url: normalizedEntryUrl,
        depth: 0,
        is_entry_page: true,
        status: 'DISCOVERED',
      },
      { onConflict: 'job_id,normalized_url' }
    );
    if (pageErr && !isMissingRelationError(pageErr)) {
      throw new Error(`Failed to record entry discovered page: ${pageErr.message}`);
    }

    await this.recordJobEventSafe({
      job_id: createdJob.id,
      event_type: 'JOB_CREATED',
      to_status: initialStatus,
      idempotency_key: `job-created:${createdJob.id}`,
      message: `Created analysis job for ${normalizedDomain}`,
      metadata: toJsonValue({ crawlDepth, viewports }),
    });

    await this.recordAuditLogSafe({
      job_id: createdJob.id,
      stage: initialStatus,
      level: 'INFO',
      message: `Created durable analysis job for ${normalizedDomain}`,
    });

    return { job: createdJob, deduplicated: false };
  }

  async findJobByIdempotencyKey(userId: string, idempotencyKey: string) {
    if (!userId || !idempotencyKey) return null;
    const { data } = await this.supabase
      .from('analysis_jobs')
      .select('*')
      .eq('user_id', userId)
      .eq('idempotency_key', idempotencyKey)
      .maybeSingle();
    return data ?? null;
  }

  async listJobsForUser(userId: string) {
    const { data, error } = await this.supabase
      .from('analysis_jobs')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false });

    if (error) {
      throw new Error(`Failed to list analysis jobs: ${error.message}`);
    }
    return data ?? [];
  }

  async requireOwnedJobBundle(jobId: string, userId: string) {
    const job = await this.verifyJobOwnership(jobId, userId);

    const [
      evidenceRes,
      blueprintsRes,
      auditLogsRes,
      discoveredRes,
      resultsRes,
      promptsRes,
      exportsRes,
      eventsRes,
    ] = await Promise.all([
      this.supabase
        .from('page_evidence')
        .select('*, visual_screenshots(*)')
        .eq('job_id', jobId)
        .order('extracted_at', { ascending: true }),
      this.supabase
        .from('blueprint_artifacts')
        .select('*')
        .eq('job_id', jobId)
        .order('generated_at', { ascending: false }),
      this.supabase
        .from('job_audit_logs')
        .select('*')
        .eq('job_id', jobId)
        .order('timestamp', { ascending: true }),
      this.supabase
        .from('discovered_pages')
        .select('*')
        .eq('job_id', jobId)
        .order('depth', { ascending: true }),
      this.supabase
        .from('analysis_results')
        .select('*')
        .eq('job_id', jobId)
        .maybeSingle(),
      this.supabase
        .from('implementation_prompts')
        .select('*')
        .eq('job_id', jobId)
        .order('phase_number', { ascending: true }),
      this.supabase
        .from('export_records')
        .select('*')
        .eq('job_id', jobId)
        .eq('user_id', userId)
        .order('created_at', { ascending: false }),
      this.supabase
        .from('job_events')
        .select('*')
        .eq('job_id', jobId)
        .order('created_at', { ascending: true }),
    ]);

    return {
      ...job,
      pageEvidence: evidenceRes.error ? [] : evidenceRes.data ?? [],
      blueprintArtifacts: blueprintsRes.error ? [] : blueprintsRes.data ?? [],
      auditLogs: auditLogsRes.error ? [] : auditLogsRes.data ?? [],
      discoveredPages:
        discoveredRes.error && isMissingRelationError(discoveredRes.error)
          ? []
          : discoveredRes.data ?? [],
      analysisResult:
        resultsRes.error && isMissingRelationError(resultsRes.error)
          ? null
          : resultsRes.data ?? null,
      implementationPrompts:
        promptsRes.error && isMissingRelationError(promptsRes.error)
          ? []
          : promptsRes.data ?? [],
      exportRecords:
        exportsRes.error && isMissingRelationError(exportsRes.error)
          ? []
          : exportsRes.data ?? [],
      jobEvents:
        eventsRes.error && isMissingRelationError(eventsRes.error)
          ? []
          : eventsRes.data ?? [],
    };
  }

  async transitionJobStatus(
    jobId: string,
    userId: string,
    toStatus: DurableJobStatus,
    options: JobStatusTransitionOptions = {}
  ): Promise<AnalysisJobRow> {
    const existing = await this.verifyJobOwnership(jobId, userId);

    if (existing.status === toStatus) {
      return existing;
    }

    assertValidJobTransition(existing.status, toStatus);

    const nowIso = new Date().toISOString();
    const isTerminal = TERMINAL_JOB_STATUSES.has(toStatus);
    const isActive = ACTIVE_RUNNING_STATUSES.has(toStatus);

    const patch: Database['public']['Tables']['analysis_jobs']['Update'] = {
      status: toStatus,
    };
    if (options.progressPercent !== undefined) {
      patch.progress_percent = options.progressPercent;
    } else if (toStatus === 'COMPLETED') {
      patch.progress_percent = 100;
    }
    if (options.progressCompletedUnits !== undefined) {
      patch.progress_completed_units = options.progressCompletedUnits;
    } else if (toStatus === 'COMPLETED') {
      patch.progress_completed_units = Math.max(existing.progress_total_units ?? 1, 1);
    }
    if (options.progressTotalUnits !== undefined) {
      patch.progress_total_units = options.progressTotalUnits;
    }
    patch.current_stage_label =
      options.currentStageLabel !== undefined
        ? options.currentStageLabel
        : defaultStageLabelForStatus(toStatus);

    if (options.workerId !== undefined) {
      patch.worker_id = isTerminal ? null : options.workerId;
    } else if (isTerminal) {
      patch.worker_id = null;
    }
    if (isTerminal) {
      patch.lease_expires_at = null;
      patch.deadline_at = null;
      patch.next_run_at = null;
      patch.completed_at = existing.completed_at ?? nowIso;
    }
    if (toStatus === 'QUEUED') {
      patch.queued_at = existing.queued_at ?? nowIso;
      patch.next_run_at = options.nextRunAt ? options.nextRunAt.toISOString() : nowIso;
    }
    if (isActive && !existing.started_at) {
      patch.started_at = nowIso;
    }
    if (options.errorCategory !== undefined) {
      patch.error_category = options.errorCategory;
    }
    if (options.errorCode !== undefined) {
      patch.error_code = options.errorCode;
    }
    if (options.errorMessage !== undefined) {
      patch.error_message = options.errorMessage;
    }
    if (options.durationMs !== undefined) {
      patch.duration_ms = options.durationMs;
    }

    const { data, error } = await this.supabase
      .from('analysis_jobs')
      .update(patch)
      .eq('id', jobId)
      .eq('user_id', userId)
      .eq('status', existing.status)
      .select('*')
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to transition job status: ${error.message}`);
    }
    if (!data) {
      throw new ConflictError('Job status changed concurrently; retry transition');
    }

    const eventType =
      toStatus === 'FAILED'
        ? 'JOB_FAILED'
        : toStatus === 'CANCELLED'
        ? 'JOB_CANCELLED'
        : 'STATUS_TRANSITION';

    await this.recordJobEventSafe({
      job_id: jobId,
      event_type: eventType,
      from_status: existing.status,
      to_status: toStatus,
      worker_id: options.workerId ?? existing.worker_id,
      attempt_number: existing.attempt_count,
      idempotency_key: options.eventIdempotencyKey ?? null,
      message: options.message ?? `Transitioned job ${existing.status} -> ${toStatus}`,
      metadata: options.metadata ? toJsonValue(options.metadata) : null,
    });

    await this.recordAuditLogSafe({
      job_id: jobId,
      stage: toStatus,
      level: toStatus === 'FAILED' ? 'ERROR' : 'INFO',
      message: options.message ?? `Transitioned ${existing.status} -> ${toStatus}`,
    });

    return data;
  }

  async cancelJob(
    jobId: string,
    userId: string,
    reason = 'Cancelled by owner'
  ): Promise<AnalysisJobRow> {
    const existing = await this.verifyJobOwnership(jobId, userId);

    if (existing.status === 'CANCELLED') {
      return existing;
    }

    assertValidJobTransition(existing.status, 'CANCELLED');

    const nowIso = new Date().toISOString();
    const { data, error } = await this.supabase
      .from('analysis_jobs')
      .update({
        status: 'CANCELLED',
        cancel_requested_at: existing.cancel_requested_at ?? nowIso,
        cancelled_at: nowIso,
        cancellation_reason: reason,
        completed_at: nowIso,
        worker_id: null,
        lease_expires_at: null,
        deadline_at: null,
        next_run_at: null,
        error_category: 'CANCELLED',
        current_stage_label: 'Cancelled by user',
      })
      .eq('id', jobId)
      .eq('user_id', userId)
      .eq('status', existing.status)
      .select('*')
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to cancel analysis job: ${error.message}`);
    }
    if (!data) {
      throw new ConflictError('Job status changed concurrently during cancellation');
    }

    await this.recordJobEventSafe({
      job_id: jobId,
      event_type: 'JOB_CANCELLED',
      from_status: existing.status,
      to_status: 'CANCELLED',
      worker_id: existing.worker_id,
      attempt_number: existing.attempt_count,
      message: reason,
    });

    await this.recordAuditLogSafe({
      job_id: jobId,
      stage: 'CANCELLED',
      level: 'WARN',
      message: reason,
    });

    return data;
  }

  async claimNextQueuedJob(
    workerId: string,
    leaseDurationMs = 180_000,
    options: ClaimJobOptions = {}
  ): Promise<AnalysisJobRow | null> {
    const now = options.now ?? new Date();
    const nowIso = now.toISOString();

    const { data: candidates, error } = await this.supabase
      .from('analysis_jobs')
      .select('*')
      .eq('status', 'QUEUED')
      .is('worker_id', null)
      .is('cancel_requested_at', null)
      .or(`next_run_at.is.null,next_run_at.lte.${nowIso}`)
      .order('created_at', { ascending: true })
      .limit(20);

    if (error || !candidates || candidates.length === 0) {
      return null;
    }

    let runningCountByUser: Map<string, number> | null = null;
    if (options.maxConcurrentPerUser !== undefined) {
      const userIds = Array.from(new Set(candidates.map((c) => c.user_id)));
      const { data: runningRows } = await this.supabase
        .from('analysis_jobs')
        .select('user_id')
        .in('status', Array.from(ACTIVE_RUNNING_STATUSES))
        .in('user_id', userIds);

      runningCountByUser = new Map<string, number>();
      for (const row of runningRows ?? []) {
        runningCountByUser.set(row.user_id, (runningCountByUser.get(row.user_id) ?? 0) + 1);
      }
    }

    for (const candidate of candidates) {
      if (candidate.attempt_count >= candidate.max_attempts) {
        continue;
      }
      if (
        options.maxConcurrentPerUser !== undefined &&
        runningCountByUser &&
        (runningCountByUser.get(candidate.user_id) ?? 0) >= options.maxConcurrentPerUser
      ) {
        continue;
      }

      const nowMs = now.getTime();
      const leaseIso = new Date(nowMs + leaseDurationMs).toISOString();
      const deadlineIso = new Date(nowMs + (candidate.timeout_ms || 180_000)).toISOString();

      const { data: claimed, error: claimErr } = await this.supabase
        .from('analysis_jobs')
        .update({
          status: 'INSPECTING',
          worker_id: workerId,
          heartbeat_at: nowIso,
          lease_expires_at: leaseIso,
          deadline_at: deadlineIso,
          next_run_at: null,
          current_stage_label: defaultStageLabelForStatus('INSPECTING'),
          attempt_count: candidate.attempt_count + 1,
          started_at: candidate.started_at ?? nowIso,
        })
        .eq('id', candidate.id)
        .eq('status', 'QUEUED')
        .is('worker_id', null)
        .is('cancel_requested_at', null)
        .eq('attempt_count', candidate.attempt_count)
        .select('*')
        .maybeSingle();

      if (!claimErr && claimed) {
        await this.recordJobEventSafe({
          job_id: claimed.id,
          event_type: 'WORKER_CLAIMED',
          from_status: 'QUEUED',
          to_status: 'INSPECTING',
          worker_id: workerId,
          attempt_number: claimed.attempt_count,
          message: `Worker ${workerId} claimed job (attempt ${claimed.attempt_count}/${claimed.max_attempts})`,
        });
        await this.recordAuditLogSafe({
          job_id: claimed.id,
          stage: 'INSPECTING',
          level: 'INFO',
          message: `Worker ${workerId} started attempt ${claimed.attempt_count}/${claimed.max_attempts}`,
        });
        return claimed;
      }
    }

    return null;
  }

  async heartbeatJob(
    jobId: string,
    workerId: string,
    extendLeaseMs = 180_000
  ): Promise<boolean> {
    const now = new Date();
    const { data, error } = await this.supabase
      .from('analysis_jobs')
      .update({
        heartbeat_at: now.toISOString(),
        lease_expires_at: new Date(now.getTime() + extendLeaseMs).toISOString(),
      })
      .eq('id', jobId)
      .eq('worker_id', workerId)
      .is('cancel_requested_at', null)
      .in('status', Array.from(ACTIVE_RUNNING_STATUSES))
      .select('id');

    return !error && Array.isArray(data) && data.length > 0;
  }

  async checkWorkerLeaseAndCancellation(
    jobId: string,
    workerId: string
  ): Promise<HeartbeatResult> {
    const { data: row, error } = await this.supabase
      .from('analysis_jobs')
      .select('status, worker_id, cancel_requested_at')
      .eq('id', jobId)
      .maybeSingle();

    if (error || !row) {
      return { alive: false, cancelRequested: false, currentStatus: null };
    }
    if (row.status === 'CANCELLED' || row.cancel_requested_at !== null) {
      return { alive: false, cancelRequested: true, currentStatus: row.status };
    }
    const alive =
      row.worker_id === workerId &&
      ACTIVE_RUNNING_STATUSES.has(row.status as DurableJobStatus);
    return {
      alive,
      cancelRequested: false,
      currentStatus: row.status,
    };
  }

  async transitionWorkerStage(
    jobId: string,
    workerId: string,
    toStatus: DurableJobStatus,
    options: JobStatusTransitionOptions = {}
  ): Promise<AnalysisJobRow> {
    const { data: existing, error: fetchErr } = await this.supabase
      .from('analysis_jobs')
      .select('*')
      .eq('id', jobId)
      .maybeSingle();

    if (fetchErr || !existing) {
      throw new NotFoundError('Analysis job not found');
    }
    if (existing.status === 'CANCELLED' || existing.cancel_requested_at !== null) {
      throw new JobCancelledError('Analysis job was cancelled');
    }
    if (existing.worker_id !== workerId) {
      throw new StaleWorkerLeaseError(jobId, workerId);
    }

    assertValidJobTransition(existing.status, toStatus);

    const totalUnits = options.progressTotalUnits ?? existing.progress_total_units;
    const completedUnits =
      options.progressCompletedUnits ?? existing.progress_completed_units;
    const progressPercent =
      options.progressPercent ??
      computeRealProgressPercent(completedUnits, totalUnits, toStatus);

    const { data, error } = await this.supabase
      .from('analysis_jobs')
      .update({
        status: toStatus,
        progress_completed_units: completedUnits,
        progress_total_units: totalUnits,
        progress_percent: progressPercent,
        current_stage_label:
          options.currentStageLabel ?? defaultStageLabelForStatus(toStatus),
        heartbeat_at: new Date().toISOString(),
      })
      .eq('id', jobId)
      .eq('worker_id', workerId)
      .eq('status', existing.status)
      .is('cancel_requested_at', null)
      .select('*')
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to transition worker stage: ${error.message}`);
    }
    if (!data) {
      throw new StaleWorkerLeaseError(jobId, workerId);
    }

    await this.recordJobEventSafe({
      job_id: jobId,
      event_type: 'STATUS_TRANSITION',
      from_status: existing.status,
      to_status: toStatus,
      worker_id: workerId,
      attempt_number: existing.attempt_count,
      idempotency_key: options.eventIdempotencyKey ?? null,
      message: options.message ?? `Stage ${existing.status} -> ${toStatus}`,
      metadata: options.metadata ? toJsonValue(options.metadata) : null,
    });

    await this.recordAuditLogSafe({
      job_id: jobId,
      stage: toStatus,
      level: 'INFO',
      message: options.message ?? defaultStageLabelForStatus(toStatus),
    });

    return data;
  }

  async updateWorkerProgress(
    jobId: string,
    workerId: string,
    update: WorkerProgressUpdate
  ) {
    const { data: existing, error: fetchErr } = await this.supabase
      .from('analysis_jobs')
      .select('id, status, worker_id, cancel_requested_at')
      .eq('id', jobId)
      .maybeSingle();

    if (fetchErr || !existing) {
      throw new NotFoundError('Analysis job not found');
    }
    if (existing.status === 'CANCELLED' || existing.cancel_requested_at !== null) {
      throw new JobCancelledError('Analysis job was cancelled');
    }
    if (
      existing.worker_id !== workerId ||
      !ACTIVE_RUNNING_STATUSES.has(existing.status as DurableJobStatus)
    ) {
      throw new StaleWorkerLeaseError(jobId, workerId);
    }

    const totalUnits = Math.max(1, update.totalUnits);
    const completedUnits = Math.max(0, Math.min(update.completedUnits, totalUnits));
    const percent = computeRealProgressPercent(
      completedUnits,
      totalUnits,
      update.status ?? existing.status
    );

    const { data, error } = await this.supabase
      .from('analysis_jobs')
      .update({
        progress_completed_units: completedUnits,
        progress_total_units: totalUnits,
        progress_percent: percent,
        current_stage_label: update.stageLabel ?? undefined,
        heartbeat_at: new Date().toISOString(),
      })
      .eq('id', jobId)
      .eq('worker_id', workerId)
      .eq('status', existing.status)
      .is('cancel_requested_at', null)
      .select('*')
      .maybeSingle();

    if (error || !data) {
      throw new StaleWorkerLeaseError(jobId, workerId);
    }

    if (update.message) {
      await this.recordAuditLogSafe({
        job_id: jobId,
        stage: existing.status,
        level: 'INFO',
        message: update.message,
      });
    }

    return data;
  }

  async recordFailureAndScheduleRetryOrFail(
    jobId: string,
    workerId: string | null,
    failure: ClassifiedFailure,
    options: HandleFailureOptions = {}
  ): Promise<FailureResolutionResult> {
    const now = options.now ?? new Date();
    const nowIso = now.toISOString();

    const { data: existing, error: fetchErr } = await this.supabase
      .from('analysis_jobs')
      .select('*')
      .eq('id', jobId)
      .maybeSingle();

    if (fetchErr || !existing) {
      throw new NotFoundError('Analysis job not found');
    }

    if (existing.status === 'CANCELLED' || existing.cancel_requested_at !== null) {
      if (existing.status !== 'CANCELLED') {
        const { data: cancelled } = await this.supabase
          .from('analysis_jobs')
          .update({
            status: 'CANCELLED',
            cancelled_at: existing.cancelled_at ?? nowIso,
            completed_at: existing.completed_at ?? nowIso,
            worker_id: null,
            lease_expires_at: null,
            deadline_at: null,
            next_run_at: null,
            error_category: 'CANCELLED',
          })
          .eq('id', jobId)
          .select('*')
          .maybeSingle();
        return { action: 'CANCELLED', job: cancelled ?? existing };
      }
      return { action: 'CANCELLED', job: existing };
    }

    if (workerId && existing.worker_id && existing.worker_id !== workerId) {
      return { action: 'STALE_LEASE', job: existing };
    }

    const canRetry =
      failure.retryable &&
      existing.attempt_count < existing.max_attempts &&
      ACTIVE_RUNNING_STATUSES.has(existing.status as DurableJobStatus);

    if (canRetry) {
      const retryDelayMs = computeRetryBackoffMs(existing.attempt_count, options);
      const nextRunAt = new Date(now.getTime() + retryDelayMs);

      const { data: updated, error } = await this.supabase
        .from('analysis_jobs')
        .update({
          status: 'QUEUED',
          worker_id: null,
          lease_expires_at: null,
          deadline_at: null,
          next_run_at: nextRunAt.toISOString(),
          error_category: failure.category,
          error_code: failure.code,
          error_message: failure.message,
          last_error_at: nowIso,
          current_stage_label: `Scheduled retry ${existing.attempt_count + 1}/${existing.max_attempts} in ${retryDelayMs}ms`,
        })
        .eq('id', jobId)
        .eq('status', existing.status)
        .select('*')
        .maybeSingle();

      if (error || !updated) {
        return { action: 'STALE_LEASE', job: existing };
      }

      await this.recordJobEventSafe({
        job_id: jobId,
        event_type: 'STATUS_TRANSITION',
        from_status: existing.status,
        to_status: 'QUEUED',
        worker_id: workerId,
        attempt_number: existing.attempt_count,
        message: `Transient failure (${failure.code}); scheduled retry in ${retryDelayMs}ms (attempt ${existing.attempt_count}/${existing.max_attempts})`,
        metadata: toJsonValue({
          errorCategory: failure.category,
          errorCode: failure.code,
          retryDelayMs,
          nextRunAt: nextRunAt.toISOString(),
        }),
      });

      await this.recordAuditLogSafe({
        job_id: jobId,
        stage: existing.status,
        level: 'WARN',
        message: `[${failure.category}:${failure.code}] ${failure.message} — retrying in ${retryDelayMs}ms`,
      });

      return { action: 'RETRIED', job: updated, retryDelayMs, nextRunAt };
    }

    assertValidJobTransition(existing.status, 'FAILED');

    const { data: failedJob, error } = await this.supabase
      .from('analysis_jobs')
      .update({
        status: 'FAILED',
        worker_id: null,
        lease_expires_at: null,
        deadline_at: null,
        next_run_at: null,
        error_category: failure.category,
        error_code: failure.code,
        error_message: failure.message,
        last_error_at: nowIso,
        completed_at: nowIso,
        duration_ms: options.durationMs ?? existing.duration_ms,
        current_stage_label: `Failed (${failure.category}: ${failure.code})`,
      })
      .eq('id', jobId)
      .eq('status', existing.status)
      .select('*')
      .single();

    const finalJob = assertSupabaseData(failedJob, error, 'Failed to mark job FAILED');

    await this.recordJobEventSafe({
      job_id: jobId,
      event_type: 'JOB_FAILED',
      from_status: existing.status,
      to_status: 'FAILED',
      worker_id: workerId,
      attempt_number: existing.attempt_count,
      message: `[${failure.category}:${failure.code}] ${failure.message}`,
      metadata: toJsonValue({
        errorCategory: failure.category,
        errorCode: failure.code,
        retryable: failure.retryable,
        attemptCount: existing.attempt_count,
        maxAttempts: existing.max_attempts,
      }),
    });

    await this.recordAuditLogSafe({
      job_id: jobId,
      stage: 'FAILED',
      level: 'ERROR',
      message: `[${failure.category}:${failure.code}] ${failure.message}`,
    });

    return { action: 'FAILED', job: finalJob };
  }

  async releaseWorkerLease(
    jobId: string,
    workerId: string,
    reason = 'Worker graceful shutdown released job back to queue'
  ): Promise<boolean> {
    const now = new Date();
    const nowIso = now.toISOString();

    const { data: existing } = await this.supabase
      .from('analysis_jobs')
      .select('*')
      .eq('id', jobId)
      .maybeSingle();

    if (
      !existing ||
      existing.worker_id !== workerId ||
      !ACTIVE_RUNNING_STATUSES.has(existing.status as DurableJobStatus)
    ) {
      return false;
    }

    if (existing.cancel_requested_at !== null) {
      await this.supabase
        .from('analysis_jobs')
        .update({
          status: 'CANCELLED',
          cancelled_at: existing.cancelled_at ?? nowIso,
          completed_at: existing.completed_at ?? nowIso,
          worker_id: null,
          lease_expires_at: null,
          deadline_at: null,
          next_run_at: null,
          error_category: 'CANCELLED',
        })
        .eq('id', jobId);
      return true;
    }

    const { data: released } = await this.supabase
      .from('analysis_jobs')
      .update({
        status: 'QUEUED',
        worker_id: null,
        lease_expires_at: null,
        deadline_at: null,
        next_run_at: nowIso,
        attempt_count: Math.max(0, existing.attempt_count - 1),
        current_stage_label: 'Returned to queue on graceful worker shutdown',
      })
      .eq('id', jobId)
      .eq('worker_id', workerId)
      .select('id')
      .maybeSingle();

    if (released) {
      await this.recordJobEventSafe({
        job_id: jobId,
        event_type: 'STALE_RECOVERED',
        from_status: existing.status,
        to_status: 'QUEUED',
        worker_id: workerId,
        attempt_number: existing.attempt_count,
        message: reason,
      });
      return true;
    }

    return false;
  }

  async recoverStaleJobs(
    nowOrOptions: Date | RecoverStaleJobsOptions = new Date()
  ): Promise<RecoverStaleJobsSummary> {
    const now =
      nowOrOptions instanceof Date ? nowOrOptions : nowOrOptions.now ?? new Date();
    const baseDelayMs =
      nowOrOptions instanceof Date ? 0 : nowOrOptions.baseDelayMs ?? 0;
    const maxDelayMs =
      nowOrOptions instanceof Date ? 0 : nowOrOptions.maxDelayMs ?? 60_000;
    const nowIso = now.toISOString();

    const { data: staleJobs, error } = await this.supabase
      .from('analysis_jobs')
      .select('*')
      .in('status', Array.from(ACTIVE_RUNNING_STATUSES))
      .or(`lease_expires_at.lt.${nowIso},deadline_at.lt.${nowIso}`);

    if (error || !staleJobs) {
      return { requeued: 0, failed: 0 };
    }

    let requeued = 0;
    let failed = 0;

    for (const job of staleJobs) {
      if (job.cancel_requested_at !== null) {
        await this.supabase
          .from('analysis_jobs')
          .update({
            status: 'CANCELLED',
            cancelled_at: job.cancelled_at ?? nowIso,
            completed_at: job.completed_at ?? nowIso,
            worker_id: null,
            lease_expires_at: null,
            deadline_at: null,
            next_run_at: null,
            error_category: 'CANCELLED',
          })
          .eq('id', job.id)
          .eq('status', job.status);
        continue;
      }

      const isDeadlineTimeout = Boolean(
        job.deadline_at && new Date(job.deadline_at).getTime() < now.getTime()
      );
      const failureCode = isDeadlineTimeout ? 'JOB_TIMEOUT' : 'WORKER_CRASH_MAX_RETRIES';
      const failureCategory: FailureCategory = isDeadlineTimeout ? 'TIMEOUT' : 'TRANSIENT';

      if (job.attempt_count < job.max_attempts) {
        const delayMs =
          baseDelayMs > 0
            ? computeRetryBackoffMs(job.attempt_count, {
                baseDelayMs,
                maxDelayMs,
                jitterRatio: 0,
              })
            : 0;
        const nextRunIso = new Date(now.getTime() + delayMs).toISOString();

        const { data: updated } = await this.supabase
          .from('analysis_jobs')
          .update({
            status: 'QUEUED',
            worker_id: null,
            lease_expires_at: null,
            deadline_at: null,
            next_run_at: nextRunIso,
            error_category: failureCategory,
            error_code: isDeadlineTimeout ? 'JOB_TIMEOUT' : 'WORKER_LEASE_EXPIRED',
            last_error_at: nowIso,
            current_stage_label: `Recovered from interruption; queued for attempt ${job.attempt_count + 1}/${job.max_attempts}`,
          })
          .eq('id', job.id)
          .eq('status', job.status)
          .select('*')
          .maybeSingle();

        if (updated) {
          requeued += 1;
          await this.recordJobEventSafe({
            job_id: job.id,
            event_type: 'STALE_RECOVERED',
            from_status: job.status,
            to_status: 'QUEUED',
            worker_id: job.worker_id,
            attempt_number: job.attempt_count,
            message: `Recovered stale job after ${
              isDeadlineTimeout ? 'deadline timeout' : 'lease expiry'
            } (attempt ${job.attempt_count}/${job.max_attempts})`,
          });
        }
      } else {
        const { data: updated } = await this.supabase
          .from('analysis_jobs')
          .update({
            status: 'FAILED',
            worker_id: null,
            lease_expires_at: null,
            deadline_at: null,
            next_run_at: null,
            completed_at: nowIso,
            last_error_at: nowIso,
            error_category: failureCategory,
            error_code: failureCode,
            error_message: isDeadlineTimeout
              ? 'Job exceeded maximum execution deadline across all allowed attempts.'
              : 'Analysis halted after exhausting worker retry budget.',
          })
          .eq('id', job.id)
          .eq('status', job.status)
          .select('*')
          .maybeSingle();

        if (updated) {
          failed += 1;
          await this.recordJobEventSafe({
            job_id: job.id,
            event_type: 'JOB_FAILED',
            from_status: job.status,
            to_status: 'FAILED',
            worker_id: job.worker_id,
            attempt_number: job.attempt_count,
            message: `Marked job FAILED after exhausting maximum recovery attempts (${failureCode})`,
          });
        }
      }
    }

    return { requeued, failed };
  }

  async upsertDiscoveredPage(
    jobId: string,
    userId: string,
    input: UpsertDiscoveredPageInput
  ) {
    await this.verifyJobOwnership(jobId, userId);

    const normalizedUrl = normalizePageUrl(input.url);
    const { data, error } = await this.supabase
      .from('discovered_pages')
      .upsert(
        {
          job_id: jobId,
          url: input.url,
          normalized_url: normalizedUrl,
          depth: input.depth ?? 0,
          is_entry_page: input.isEntryPage ?? false,
          status: input.status ?? 'DISCOVERED',
          http_status: input.httpStatus ?? null,
          error_code: input.errorCode ?? null,
        },
        { onConflict: 'job_id,normalized_url' }
      )
      .select('*')
      .single();

    return assertSupabaseData(data, error, 'Failed to upsert discovered page');
  }

  async recordPageEvidenceAndScreenshots(
    jobId: string,
    userId: string,
    input: RecordPageEvidenceInput
  ) {
    if (input.domSnapshotStorageKey) {
      assertSafeObjectStorageKey(
        input.domSnapshotStorageKey,
        'domSnapshotStorageKey'
      );
    }
    for (const s of input.screenshots ?? []) {
      assertSafeObjectStorageKey(s.storageKey, 'screenshot.storageKey');
    }

    const ownerJob = await this.verifyJobOwnership(jobId, userId);

    let discoveredPageId = input.discoveredPageId ?? null;
    if (!discoveredPageId) {
      const normalizedUrl = normalizePageUrl(input.pageUrl);
      const { data: page, error: pageErr } = await this.supabase
        .from('discovered_pages')
        .upsert(
          {
            job_id: jobId,
            url: input.pageUrl,
            normalized_url: normalizedUrl,
            status: 'COMPLETED',
            inspected_at: new Date().toISOString(),
          },
          { onConflict: 'job_id,normalized_url' }
        )
        .select('id')
        .maybeSingle();

      if (!pageErr && page) {
        discoveredPageId = page.id;
      } else if (pageErr && !isMissingRelationError(pageErr)) {
        throw new Error(`Failed to upsert discovered page: ${pageErr.message}`);
      }
    }

    const { data: evidenceRow, error: evErr } = await this.supabase
      .from('page_evidence')
      .upsert(
        {
          job_id: jobId,
          discovered_page_id: discoveredPageId,
          page_url: input.pageUrl,
          page_title: input.pageTitle,
          meta_tags: toJsonValue(input.metaTags),
          dom_structure: toJsonValue(input.domStructure),
          computed_typography: toJsonValue(input.computedTypography),
          computed_colors: toJsonValue(input.computedColors),
          computed_spacing: toJsonValue(input.computedSpacing),
          detected_components: toJsonValue(input.detectedComponents),
          dom_node_count: input.domNodeCount,
          dom_snapshot_storage_key: input.domSnapshotStorageKey ?? null,
        },
        { onConflict: 'job_id,page_url' }
      )
      .select('*')
      .single();

    const evidence = assertSupabaseData(
      evidenceRow,
      evErr,
      'Failed to persist page evidence'
    );

    const savedShots: Database['public']['Tables']['visual_screenshots']['Row'][] = [];
    for (const shot of input.screenshots ?? []) {
      const { data: shotRow, error: shotErr } = await this.supabase
        .from('visual_screenshots')
        .upsert(
          {
            evidence_id: evidence.id,
            viewport_type: shot.viewportType,
            width: shot.width,
            height: shot.height,
            storage_bucket: shot.storageBucket ?? 'rebuildiq-artifacts',
            storage_key: shot.storageKey,
            file_hash: shot.fileHash,
            file_size_bytes: shot.fileSizeBytes,
            mime_type: shot.mimeType ?? 'image/png',
          },
          { onConflict: 'evidence_id,viewport_type' }
        )
        .select('*')
        .single();

      savedShots.push(
        assertSupabaseData(shotRow, shotErr, 'Failed to persist visual screenshot')
      );
    }

    await this.recordJobEventSafe({
      job_id: jobId,
      event_type: 'EVIDENCE_CAPTURED',
      attempt_number: ownerJob.attempt_count,
      idempotency_key: input.eventIdempotencyKey ?? null,
      message: `Captured DOM & style evidence for ${input.pageUrl}`,
    });

    return {
      ...evidence,
      screenshots: savedShots,
    };
  }

  async saveAnalysisResultsAndBlueprint(
    jobId: string,
    userId: string,
    input: SaveAnalysisAndBlueprintInput
  ) {
    if (input.rawArtifactStorageKey) {
      assertSafeObjectStorageKey(
        input.rawArtifactStorageKey,
        'rawArtifactStorageKey'
      );
    }
    if (input.blueprintStorageKey) {
      assertSafeObjectStorageKey(
        input.blueprintStorageKey,
        'blueprintStorageKey'
      );
    }
    if (
      input.confidenceScore !== undefined &&
      input.confidenceScore !== null &&
      (input.confidenceScore < 0 || input.confidenceScore > 1)
    ) {
      throw new ValidationError('confidenceScore must be between 0 and 1');
    }

    const ownerJob = await this.verifyJobOwnership(jobId, userId);

    const { data: analysisResultRow, error: arErr } = await this.supabase
      .from('analysis_results')
      .upsert(
        {
          job_id: jobId,
          provider: input.provider,
          model_name: input.modelName,
          architecture_summary: input.architectureSummary,
          detected_patterns: toJsonValue(input.detectedPatterns),
          design_token_summary: toJsonValue(input.designTokenSummary),
          evidence_coverage: toJsonValue(input.evidenceCoverage),
          confidence_score: input.confidenceScore ?? null,
          raw_artifact_storage_key: input.rawArtifactStorageKey ?? null,
        },
        { onConflict: 'job_id' }
      )
      .select('*')
      .single();

    const analysisResult = assertSupabaseData(
      analysisResultRow,
      arErr,
      'Failed to save analysis results'
    );

    const version = input.blueprintVersion ?? '1.0.0';
    const combinedPrompts = input.prompts
      .map((p) => `# Phase ${p.phaseNumber}: ${p.title}\n\n${p.promptMarkdown}`)
      .join('\n---\n');

    const { data: blueprintRow, error: bpErr } = await this.supabase
      .from('blueprint_artifacts')
      .upsert(
        {
          job_id: jobId,
          analysis_result_id: analysisResult.id,
          version,
          design_system_spec: toJsonValue(input.designSystemSpec),
          component_architecture: toJsonValue(input.componentArchitecture),
          state_interactions: toJsonValue(input.stateInteractions),
          recommended_stack: toJsonValue(input.recommendedStack),
          antigravity_prompts: combinedPrompts,
          blueprint_storage_key: input.blueprintStorageKey ?? null,
        },
        { onConflict: 'job_id,version' }
      )
      .select('*')
      .single();

    const blueprint = assertSupabaseData(
      blueprintRow,
      bpErr,
      'Failed to save blueprint artifact'
    );

    const prompts: Database['public']['Tables']['implementation_prompts']['Row'][] = [];
    for (const p of input.prompts) {
      const targetTool = p.targetTool ?? 'antigravity';
      const promptHash = sha256Hex(p.promptMarkdown);

      const { data: promptRow, error: pErr } = await this.supabase
        .from('implementation_prompts')
        .upsert(
          {
            job_id: jobId,
            blueprint_id: blueprint.id,
            phase_number: p.phaseNumber,
            target_tool: targetTool,
            title: p.title,
            objective: p.objective,
            prompt_markdown: p.promptMarkdown,
            prompt_hash: promptHash,
            is_edited_by_user: p.isEditedByUser ?? false,
          },
          { onConflict: 'blueprint_id,target_tool,phase_number' }
        )
        .select('*')
        .single();

      prompts.push(
        assertSupabaseData(
          promptRow,
          pErr,
          'Failed to save implementation prompt'
        )
      );
    }

    await this.recordJobEventSafe({
      job_id: jobId,
      event_type: 'BLUEPRINT_GENERATED',
      attempt_number: ownerJob.attempt_count,
      message: `Generated blueprint v${version} with ${prompts.length} prompts`,
    });

    if (input.markCompleted) {
      await this.transitionJobStatus(jobId, userId, 'COMPLETED', {
        progressPercent: 100,
        message: 'Analysis, blueprint, and implementation prompts persisted',
      });
    }

    return {
      analysisResult,
      blueprint: {
        ...blueprint,
        prompts,
      },
    };
  }

  async recordExport(
    jobId: string,
    userId: string,
    input: RecordExportInput
  ) {
    if (input.storageKey) {
      assertSafeObjectStorageKey(input.storageKey, 'export.storageKey');
    }

    const ownerJob = await this.verifyJobOwnership(jobId, userId);

    const expiresInDays = input.expiresInDays ?? 7;
    const expiresAt = new Date(
      Date.now() + expiresInDays * 24 * 60 * 60 * 1000
    ).toISOString();

    const { data, error } = await this.supabase
      .from('export_records')
      .insert({
        job_id: jobId,
        user_id: userId,
        format: input.format,
        storage_key: input.storageKey ?? null,
        file_hash: input.fileHash ?? null,
        file_size_bytes: input.fileSizeBytes ?? null,
        status: input.status ?? 'READY',
        expires_at: expiresAt,
      })
      .select('*')
      .single();

    const exportRecord = assertSupabaseData(
      data,
      error,
      'Failed to record export artifact'
    );

    await this.recordJobEventSafe({
      job_id: jobId,
      event_type: 'EXPORT_CREATED',
      attempt_number: ownerJob.attempt_count,
      message: `Generated ${input.format} export record`,
      metadata: toJsonValue({ exportId: exportRecord.id, format: input.format }),
    });

    return exportRecord;
  }

  async markExportDownloaded(exportId: string, userId: string) {
    const { data: existing, error: findErr } = await this.supabase
      .from('export_records')
      .select('*')
      .eq('id', exportId)
      .eq('user_id', userId)
      .maybeSingle();

    if (findErr || !existing) {
      throw new NotFoundError('Export record not found');
    }

    const { data, error } = await this.supabase
      .from('export_records')
      .update({ downloaded_at: new Date().toISOString() })
      .eq('id', exportId)
      .eq('user_id', userId)
      .select('*')
      .single();

    return assertSupabaseData(data, error, 'Failed to update export download time');
  }

  async deleteJobForUser(
    jobId: string,
    userId: string
  ): Promise<DeletedJobStorageCleanup> {
    const bundle = await this.requireOwnedJobBundle(jobId, userId);

    const keys = new Set<string>();
    for (const ev of bundle.pageEvidence as Array<{
      dom_snapshot_storage_key?: string | null;
      visual_screenshots?: Array<{ storage_key: string }>;
    }>) {
      if (ev.dom_snapshot_storage_key) keys.add(ev.dom_snapshot_storage_key);
      for (const shot of ev.visual_screenshots ?? []) {
        if (shot.storage_key) keys.add(shot.storage_key);
      }
    }
    if (bundle.analysisResult?.raw_artifact_storage_key) {
      keys.add(bundle.analysisResult.raw_artifact_storage_key);
    }
    for (const bp of bundle.blueprintArtifacts) {
      if (bp.blueprint_storage_key) keys.add(bp.blueprint_storage_key);
    }
    for (const exp of bundle.exportRecords) {
      if (exp.storage_key) keys.add(exp.storage_key);
    }

    const { error } = await this.supabase
      .from('analysis_jobs')
      .delete()
      .eq('id', jobId)
      .eq('user_id', userId);

    if (error) {
      throw new Error(`Failed to delete analysis job: ${error.message}`);
    }

    return {
      deletedJobId: jobId,
      storageKeysToRemove: Array.from(keys),
    };
  }

  async purgeExpiredRetentionData(
    now = new Date()
  ): Promise<RetentionPurgeSummary> {
    const nowIso = now.toISOString();
    const keys = new Set<string>();

    const { data: expiredExports } = await this.supabase
      .from('export_records')
      .select('id, storage_key')
      .lte('expires_at', nowIso);

    for (const exp of expiredExports ?? []) {
      if (exp.storage_key) keys.add(exp.storage_key);
    }

    const expiredExportIds = (expiredExports ?? []).map((e) => e.id);
    if (expiredExportIds.length > 0) {
      await this.supabase
        .from('export_records')
        .delete()
        .in('id', expiredExportIds);
    }

    const { data: expiredJobs } = await this.supabase
      .from('analysis_jobs')
      .select(
        `
        id,
        page_evidence(dom_snapshot_storage_key, visual_screenshots(storage_key)),
        analysis_results(raw_artifact_storage_key),
        blueprint_artifacts(blueprint_storage_key),
        export_records(storage_key)
      `
      )
      .not('expires_at', 'is', null)
      .lte('expires_at', nowIso);

    const expiredJobIds: string[] = [];
    for (const job of expiredJobs ?? []) {
      expiredJobIds.push(job.id);

      const evList = Array.isArray(job.page_evidence) ? job.page_evidence : [];
      for (const ev of evList) {
        if (ev.dom_snapshot_storage_key) keys.add(ev.dom_snapshot_storage_key);
        const shots = Array.isArray(ev.visual_screenshots)
          ? ev.visual_screenshots
          : [];
        for (const s of shots) {
          if (s.storage_key) keys.add(s.storage_key);
        }
      }

      const ar = Array.isArray(job.analysis_results)
        ? job.analysis_results[0]
        : job.analysis_results;
      if (ar?.raw_artifact_storage_key) {
        keys.add(ar.raw_artifact_storage_key);
      }

      const bpList = Array.isArray(job.blueprint_artifacts)
        ? job.blueprint_artifacts
        : [];
      for (const bp of bpList) {
        if (bp.blueprint_storage_key) keys.add(bp.blueprint_storage_key);
      }

      const expList = Array.isArray(job.export_records)
        ? job.export_records
        : [];
      for (const exp of expList) {
        if (exp.storage_key) keys.add(exp.storage_key);
      }
    }

    if (expiredJobIds.length > 0) {
      await this.supabase
        .from('analysis_jobs')
        .delete()
        .in('id', expiredJobIds);
    }

    return {
      expiredExportsDeleted: expiredExportIds.length,
      expiredJobsDeleted: expiredJobIds.length,
      storageKeysToRemove: Array.from(keys),
    };
  }

  async completeJobIdempotently(
    jobId: string,
    userId: string,
    workerId: string,
    input: SaveAnalysisAndBlueprintInput & { durationMs?: number }
  ) {
    const existingJob = await this.verifyJobOwnership(jobId, userId);

    if (existingJob.status === 'COMPLETED') {
      const version = input.blueprintVersion ?? '1.0.0';
      const [arRes, bpRes] = await Promise.all([
        this.supabase
          .from('analysis_results')
          .select('*')
          .eq('job_id', jobId)
          .maybeSingle(),
        this.supabase
          .from('blueprint_artifacts')
          .select('*')
          .eq('job_id', jobId)
          .eq('version', version)
          .maybeSingle(),
      ]);
      return {
        analysisResult: arRes.data ?? null,
        blueprint: bpRes.data ?? null,
        job: existingJob,
        deduplicated: true,
      };
    }

    if (existingJob.status === 'CANCELLED' || existingJob.cancel_requested_at !== null) {
      throw new JobCancelledError('Cannot complete a cancelled analysis job');
    }

    if (existingJob.worker_id && existingJob.worker_id !== workerId) {
      throw new StaleWorkerLeaseError(jobId, workerId);
    }

    assertValidJobTransition(existingJob.status, 'COMPLETED');

    const { analysisResult, blueprint } = await this.saveAnalysisResultsAndBlueprint(
      jobId,
      userId,
      { ...input, markCompleted: false }
    );

    const now = new Date();
    const nowIso = now.toISOString();
    const finalTotalUnits = Math.max(existingJob.progress_total_units ?? 1, 1);
    const durationMs =
      input.durationMs ??
      (existingJob.started_at
        ? Math.max(0, now.getTime() - new Date(existingJob.started_at).getTime())
        : null);

    const { data: completedJob, error } = await this.supabase
      .from('analysis_jobs')
      .update({
        status: 'COMPLETED',
        progress_percent: 100,
        progress_completed_units: finalTotalUnits,
        progress_total_units: finalTotalUnits,
        current_stage_label: defaultStageLabelForStatus('COMPLETED'),
        completed_at: nowIso,
        duration_ms: durationMs,
        worker_id: null,
        lease_expires_at: null,
        deadline_at: null,
        next_run_at: null,
      })
      .eq('id', jobId)
      .eq('user_id', userId)
      .eq('status', existingJob.status)
      .is('cancel_requested_at', null)
      .select('*')
      .maybeSingle();

    if (error || !completedJob) {
      throw new StaleWorkerLeaseError(jobId, workerId);
    }

    await this.recordJobEventSafe({
      job_id: jobId,
      event_type: 'BLUEPRINT_GENERATED',
      from_status: existingJob.status,
      to_status: 'COMPLETED',
      worker_id: workerId,
      attempt_number: existingJob.attempt_count,
      idempotency_key: `job-completed:${jobId}:${input.blueprintVersion ?? '1.0.0'}`,
      message: 'Analysis, blueprint, and implementation prompts completed',
    });

    await this.recordAuditLogSafe({
      job_id: jobId,
      stage: 'COMPLETED',
      level: 'INFO',
      message: 'Completed analysis and persisted blueprint artifacts',
    });

    return {
      analysisResult,
      blueprint,
      job: completedJob,
      deduplicated: false,
    };
  }

  async getUserQuotaUsage(userId: string, now = new Date()): Promise<UserQuotaUsage> {
    const dayAgoIso = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const activeStatuses = [
      'PENDING',
      'VALIDATING',
      'QUEUED',
      'INSPECTING',
      'EXTRACTING_EVIDENCE',
      'ANALYZING_AI',
      'GENERATING_BLUEPRINT',
    ];

    const [activeRes, runningRes, dailyRes] = await Promise.all([
      this.supabase
        .from('analysis_jobs')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', userId)
        .in('status', activeStatuses),
      this.supabase
        .from('analysis_jobs')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', userId)
        .in('status', Array.from(ACTIVE_RUNNING_STATUSES)),
      this.supabase
        .from('analysis_jobs')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', userId)
        .gte('created_at', dayAgoIso),
    ]);

    return {
      activeJobs: activeRes.count ?? 0,
      runningJobs: runningRes.count ?? 0,
      dailyJobs: dailyRes.count ?? 0,
    };
  }

  async getJobStatusSnapshot(
    jobId: string,
    userId: string,
    afterTimestamp?: string | null
  ): Promise<JobStatusSnapshot> {
    const job = await this.verifyJobOwnership(jobId, userId);

    const eventsQuery = this.supabase
      .from('job_events')
      .select('*')
      .eq('job_id', jobId)
      .order('created_at', { ascending: true })
      .limit(50);

    const filteredEventsQuery = afterTimestamp
      ? eventsQuery.gt('created_at', afterTimestamp)
      : eventsQuery;

    const [pagesRes, evidenceRes, arRes, bpRes, eventsRes, logsRes] = await Promise.all([
      this.supabase.from('discovered_pages').select('status').eq('job_id', jobId),
      this.supabase
        .from('page_evidence')
        .select('id, visual_screenshots(id)')
        .eq('job_id', jobId),
      this.supabase.from('analysis_results').select('id').eq('job_id', jobId).maybeSingle(),
      this.supabase.from('blueprint_artifacts').select('id').eq('job_id', jobId),
      filteredEventsQuery,
      this.supabase
        .from('job_audit_logs')
        .select('*')
        .eq('job_id', jobId)
        .order('timestamp', { ascending: true })
        .limit(50),
    ]);

    const pages = pagesRes.data ?? [];
    const evList = evidenceRes.data ?? [];
    const viewportsArr = Array.isArray(job.viewports_config) ? job.viewports_config : ['desktop'];
    const screenshotsCaptured = evList.reduce((sum, ev) => {
      const shots = Array.isArray((ev as any).visual_screenshots)
        ? (ev as any).visual_screenshots
        : [];
      return sum + shots.length;
    }, 0);

    const progress = buildProgressSnapshot({
      status: job.status,
      completedUnits: job.progress_completed_units ?? 0,
      totalUnits: job.progress_total_units ?? 0,
      currentStageLabel: job.current_stage_label ?? null,
      workBreakdown: {
        pagesDiscovered: Math.max(1, pages.length),
        pagesCompleted: pages.filter((p) => p.status === 'COMPLETED').length,
        pagesFailed: pages.filter((p) => p.status === 'FAILED').length,
        screenshotsCaptured,
        viewportsTarget: Math.max(1, viewportsArr.length),
        aiAnalyzed: Boolean(arRes.data),
        blueprintGenerated: (bpRes.data ?? []).length > 0,
      },
    });

    return {
      job: {
        id: job.id,
        targetUrl: job.target_url,
        normalizedDomain: job.normalized_domain,
        status: job.status as DurableJobStatus,
        attemptCount: job.attempt_count,
        maxAttempts: job.max_attempts,
        workerId: job.worker_id,
        nextRunAt: job.next_run_at ?? null,
        timeoutMs: job.timeout_ms ?? 180_000,
        deadlineAt: job.deadline_at ?? null,
        errorCategory: (job.error_category as any) ?? null,
        errorCode: job.error_code,
        errorMessage: job.error_message,
        durationMs: job.duration_ms,
        createdAt: job.created_at,
        queuedAt: job.queued_at ?? null,
        startedAt: job.started_at,
        completedAt: job.completed_at,
        cancelledAt: job.cancelled_at,
        cancelRequestedAt: job.cancel_requested_at ?? null,
        cancellationReason: job.cancellation_reason,
        updatedAt: job.updated_at,
      },
      progress,
      recentEvents: (eventsRes.data ?? []).map((ev) => ({
        id: ev.id,
        eventType: ev.event_type,
        fromStatus: ev.from_status,
        toStatus: ev.to_status,
        attemptNumber: ev.attempt_number,
        message: ev.message,
        metadata: ev.metadata,
        createdAt: ev.created_at,
      })),
      auditLogs: (logsRes.data ?? []).map((l) => ({
        id: l.id,
        stage: l.stage,
        level: l.level,
        message: l.message,
        timestamp: l.timestamp,
      })),
    };
  }

  async getOrchestrationQueueCounts(userId?: string): Promise<QueueDepthCounts> {
    const nowIso = new Date().toISOString();
    const countFor = async (statusFilter: string | string[], extra?: (q: any) => any) => {
      let query = this.supabase.from('analysis_jobs').select('id', { count: 'exact', head: true });
      if (userId) {
        query = query.eq('user_id', userId);
      }
      if (Array.isArray(statusFilter)) {
        query = query.in('status', statusFilter);
      } else {
        query = query.eq('status', statusFilter);
      }
      if (extra) {
        query = extra(query);
      }
      const res = await query;
      return res.count ?? 0;
    };

    const [pending, validating, queuedReady, queuedDelayed, running, completed, failed, cancelled] =
      await Promise.all([
        countFor('PENDING'),
        countFor('VALIDATING'),
        countFor('QUEUED', (q) => q.or(`next_run_at.is.null,next_run_at.lte.${nowIso}`)),
        countFor('QUEUED', (q) => q.gt('next_run_at', nowIso)),
        countFor(Array.from(ACTIVE_RUNNING_STATUSES)),
        countFor('COMPLETED'),
        countFor('FAILED'),
        countFor('CANCELLED'),
      ]);

    return {
      pending,
      validating,
      queuedReady,
      queuedDelayed,
      running,
      completed,
      failed,
      cancelled,
    };
  }
}
