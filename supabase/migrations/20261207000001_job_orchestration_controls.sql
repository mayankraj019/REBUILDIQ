-- Migration: 20261207000001_job_orchestration_controls.sql
-- Adds background-job orchestration columns, backoff scheduling, failure categorisation,
-- real progress unit tracking, deadlines, and fair per-user concurrency claiming.

ALTER TABLE public.analysis_jobs
  ADD COLUMN IF NOT EXISTS progress_completed_units integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS progress_total_units integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS current_stage_label text,
  ADD COLUMN IF NOT EXISTS next_run_at timestamptz,
  ADD COLUMN IF NOT EXISTS queued_at timestamptz,
  ADD COLUMN IF NOT EXISTS timeout_ms integer NOT NULL DEFAULT 180000,
  ADD COLUMN IF NOT EXISTS deadline_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancel_requested_at timestamptz,
  ADD COLUMN IF NOT EXISTS error_category text,
  ADD COLUMN IF NOT EXISTS last_error_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'analysis_jobs_progress_units_bounds'
  ) THEN
    ALTER TABLE public.analysis_jobs
      ADD CONSTRAINT analysis_jobs_progress_units_bounds
      CHECK (
        
        progress_completed_units >= 0
        AND progress_total_units >= 0
        AND (progress_total_units = 0 OR progress_completed_units <= progress_total_units)
      );
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'analysis_jobs_error_category_check'
  ) THEN
    ALTER TABLE public.analysis_jobs
      ADD CONSTRAINT analysis_jobs_error_category_check
      CHECK (
        error_category IS NULL
        OR error_category IN ('TRANSIENT', 'PERMANENT', 'TIMEOUT', 'CANCELLED', 'INTERNAL')
      );
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'analysis_jobs_timeout_bounds'
  ) THEN
    ALTER TABLE public.analysis_jobs
      ADD CONSTRAINT analysis_jobs_timeout_bounds
      CHECK (timeout_ms >= 1000 AND timeout_ms <= 900000);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_analysis_jobs_claim_ready
  ON public.analysis_jobs (status, next_run_at, created_at)
  WHERE status = 'QUEUED';

-- Drop prior 2-arg overload so callers with 2 or 3 args resolve to the upgraded function
DROP FUNCTION IF EXISTS private.claim_next_analysis_job(text, integer);

-- Update atomic SKIP LOCKED worker claim with backoff readiness (`next_run_at`),
-- cancellation guard (`cancel_requested_at IS NULL`), and per-user running concurrency cap.
CREATE OR REPLACE FUNCTION private.claim_next_analysis_job(
  p_worker_id text,
  p_lease_seconds integer DEFAULT 180,
  p_max_concurrent_per_user integer DEFAULT 2
)
RETURNS SETOF public.analysis_jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.analysis_jobs%ROWTYPE;
BEGIN
  SELECT j.*
  INTO v_job
  FROM public.analysis_jobs j
  JOIN public.users u ON u.id = j.user_id
  WHERE j.status = 'QUEUED'
    AND j.worker_id IS NULL
    AND j.cancel_requested_at IS NULL
    AND j.attempt_count < j.max_attempts
    AND (j.next_run_at IS NULL OR j.next_run_at <= now())
    AND u.deleted_at IS NULL
    AND (
      SELECT count(*)
      FROM public.analysis_jobs running
      WHERE running.user_id = j.user_id
        AND running.status IN ('INSPECTING', 'EXTRACTING_EVIDENCE', 'ANALYZING_AI', 'GENERATING_BLUEPRINT')
    ) < GREATEST(p_max_concurrent_per_user, 1)
  ORDER BY COALESCE(j.next_run_at, j.created_at) ASC, j.created_at ASC
  LIMIT 1
  FOR UPDATE OF j SKIP LOCKED;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  UPDATE public.analysis_jobs
  SET status = 'INSPECTING',
      worker_id = p_worker_id,
      lease_expires_at = now() + make_interval(secs => p_lease_seconds),
      heartbeat_at = now(),
      started_at = COALESCE(started_at, now()),
      deadline_at = now() + make_interval(secs => GREATEST(1, CEIL(timeout_ms / 1000.0)::integer)),
      attempt_count = attempt_count + 1
  WHERE id = v_job.id
  RETURNING * INTO v_job;

  INSERT INTO public.job_events (
    job_id,
    event_type,
    from_status,
    to_status,
    worker_id,
    attempt_number,
    message
  )
  VALUES (
    v_job.id,
    'WORKER_CLAIMED',
    'QUEUED',
    'INSPECTING',
    p_worker_id,
    v_job.attempt_count,
    format('Worker %s claimed job on attempt %s/%s', p_worker_id, v_job.attempt_count, v_job.max_attempts)
  );

  RETURN NEXT v_job;
END;
$$;

REVOKE ALL ON FUNCTION private.claim_next_analysis_job(text, integer, integer) FROM PUBLIC, anon, authenticated;

-- Drop prior 0-arg overload so callers resolve cleanly to the upgraded function
DROP FUNCTION IF EXISTS private.recover_stale_analysis_jobs();

-- Upgrade stale job recovery to handle expired leases, expired overall deadlines,
-- pending cancellations, and bounded exponential backoff on requeued attempts.
CREATE OR REPLACE FUNCTION private.recover_stale_analysis_jobs(
  p_base_backoff_seconds integer DEFAULT 2,
  p_max_backoff_seconds integer DEFAULT 60
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_rec record;
  v_recovered integer := 0;
  v_delay_seconds integer;
BEGIN
  FOR v_rec IN
    SELECT *
    FROM public.analysis_jobs
    WHERE status IN ('INSPECTING', 'EXTRACTING_EVIDENCE', 'ANALYZING_AI', 'GENERATING_BLUEPRINT')
      AND (
        (lease_expires_at IS NOT NULL AND lease_expires_at < now())
        OR (deadline_at IS NOT NULL AND deadline_at < now())
      )
    FOR UPDATE SKIP LOCKED
  LOOP
    IF v_rec.cancel_requested_at IS NOT NULL THEN
      UPDATE public.analysis_jobs
      SET status = 'CANCELLED',
          cancelled_at = COALESCE(cancelled_at, now()),
          completed_at = COALESCE(completed_at, now()),
          worker_id = NULL,
          lease_expires_at = NULL,
          error_category = 'CANCELLED'
      WHERE id = v_rec.id;

      INSERT INTO public.job_events (
        job_id, event_type, from_status, to_status, worker_id, attempt_number, message
      )
      VALUES (
        v_rec.id, 'JOB_CANCELLED', v_rec.status, 'CANCELLED', v_rec.worker_id, v_rec.attempt_count,
        'Finalized pending cancellation during stale job recovery'
      );
    ELSIF v_rec.attempt_count < v_rec.max_attempts THEN
      v_delay_seconds := LEAST(
        GREATEST(p_max_backoff_seconds, 1),
        GREATEST(p_base_backoff_seconds, 1) * (2 ^ GREATEST(v_rec.attempt_count - 1, 0))::integer
      );

      UPDATE public.analysis_jobs
      SET status = 'QUEUED',
          worker_id = NULL,
          lease_expires_at = NULL,
          deadline_at = NULL,
          next_run_at = now() + make_interval(secs => v_delay_seconds),
          error_category = CASE
            WHEN v_rec.deadline_at IS NOT NULL AND v_rec.deadline_at < now() THEN 'TIMEOUT'
            ELSE 'TRANSIENT'
          END,
          error_code = CASE
            WHEN v_rec.deadline_at IS NOT NULL AND v_rec.deadline_at < now() THEN 'JOB_TIMEOUT'
            ELSE 'WORKER_LEASE_EXPIRED'
          END,
          last_error_at = now()
      WHERE id = v_rec.id;

      INSERT INTO public.job_events (
        job_id, event_type, from_status, to_status, worker_id, attempt_number, message
      )
      VALUES (
        v_rec.id, 'STALE_RECOVERED', v_rec.status, 'QUEUED', v_rec.worker_id, v_rec.attempt_count,
        format('Recovered stale job back to QUEUED with %ss backoff (attempt %s/%s)', v_delay_seconds, v_rec.attempt_count, v_rec.max_attempts)
      );
    ELSE
      UPDATE public.analysis_jobs
      SET status = 'FAILED',
          error_category = CASE
            WHEN v_rec.deadline_at IS NOT NULL AND v_rec.deadline_at < now() THEN 'TIMEOUT'
            ELSE 'TRANSIENT'
          END,
          error_code = CASE
            WHEN v_rec.deadline_at IS NOT NULL AND v_rec.deadline_at < now() THEN 'JOB_TIMEOUT'
            ELSE 'WORKER_CRASH_MAX_RETRIES'
          END,
          error_message = 'Analysis halted after exhausting worker recovery retries.',
          completed_at = now(),
          last_error_at = now(),
          worker_id = NULL,
          lease_expires_at = NULL
      WHERE id = v_rec.id;

      INSERT INTO public.job_events (
        job_id, event_type, from_status, to_status, worker_id, attempt_number, message
      )
      VALUES (
        v_rec.id, 'JOB_FAILED', v_rec.status, 'FAILED', v_rec.worker_id, v_rec.attempt_count,
        'Marked job FAILED after exhausting maximum recovery attempts'
      );
    END IF;

    v_recovered := v_recovered + 1;
  END LOOP;

  RETURN v_recovered;
END;
$$;

REVOKE ALL ON FUNCTION private.recover_stale_analysis_jobs(integer, integer) FROM PUBLIC, anon, authenticated;
