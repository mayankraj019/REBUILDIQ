# RebuildIQ — Background-Job Orchestration System

## 1. Overview

Website inspection, multi-viewport evidence capture, and AI blueprint synthesis are decoupled from Next.js request lifecycles. Clients submit analysis requests via `POST /api/jobs`, receive a durable job handle immediately (`201 Created`), and track real completed-work progress through authenticated adaptive polling (`GET /api/jobs/[id]/status`).

---

## 2. State-Transition Model

Allowed transitions are enforced in **three layers**:
1. TypeScript domain state machine ([state-machine.ts](../lib/db/state-machine.ts))
2. PostgreSQL `BEFORE UPDATE` trigger (`private.enforce_analysis_job_transition()` in Supabase migrations)
3. SQLite `BEFORE UPDATE` trigger (`trg_analysis_jobs_status_transition` in Prisma migrations)

```mermaid
stateDiagram-v2
    [*] --> PENDING: POST /api/jobs accepted
    PENDING --> VALIDATING: Server SSRF & quota check
    VALIDATING --> QUEUED: Preflight passed
    VALIDATING --> FAILED: Permanent preflight error
    QUEUED --> INSPECTING: Atomic worker lease claim
    INSPECTING --> EXTRACTING_EVIDENCE: Target verified & loaded
    EXTRACTING_EVIDENCE --> ANALYZING_AI: Pages & screenshots persisted
    ANALYZING_AI --> GENERATING_BLUEPRINT: AI synthesis complete
    GENERATING_BLUEPRINT --> COMPLETED: Idempotent blueprint & prompt write

    INSPECTING --> QUEUED: Transient/timeout error (attempts < max) or stale recovery
    EXTRACTING_EVIDENCE --> QUEUED: Transient/timeout error (attempts < max) or stale recovery
    ANALYZING_AI --> QUEUED: Transient/timeout error (attempts < max) or stale recovery
    GENERATING_BLUEPRINT --> QUEUED: Transient/timeout error (attempts < max) or stale recovery

    INSPECTING --> FAILED: Permanent error or retry budget exhausted
    EXTRACTING_EVIDENCE --> FAILED: Permanent error or retry budget exhausted
    ANALYZING_AI --> FAILED: Permanent error or retry budget exhausted
    GENERATING_BLUEPRINT --> FAILED: Permanent error or retry budget exhausted

    PENDING --> CANCELLED: Owner cancellation
    VALIDATING --> CANCELLED: Owner cancellation
    QUEUED --> CANCELLED: Owner cancellation
    INSPECTING --> CANCELLED: Owner cancellation
    EXTRACTING_EVIDENCE --> CANCELLED: Owner cancellation
    ANALYZING_AI --> CANCELLED: Owner cancellation
    GENERATING_BLUEPRINT --> CANCELLED: Owner cancellation

    FAILED --> QUEUED: Explicit recovery retry
    COMPLETED --> [*]
    CANCELLED --> [*]
```

---

## 3. Queue Persistence & Concurrency Control

- **Durable Queue:** Queue state (`status`, `queued_at`, `next_run_at`, `attempt_count`, `max_attempts`, `lease_expires_at`, `worker_id`, `deadline_at`, `cancel_requested_at`) lives transactionally in `analysis_jobs`. Zero queued or retrying jobs are held solely in process memory, so both web and worker restarts preserve all state.
- **Exclusive Worker Claiming:**
  - PostgreSQL (`private.claim_next_analysis_job`): uses `FOR UPDATE OF j SKIP LOCKED` filtered by `status = 'QUEUED'`, `worker_id IS NULL`, `cancel_requested_at IS NULL`, `(next_run_at IS NULL OR next_run_at <= now())`, and active-per-user running concurrency limits.
  - Prisma / SQLite (`PrismaAnalysisRepository.claimNextQueuedJob`): uses transactional compare-and-swap `updateMany({ where: { id, status: 'QUEUED', workerId: null, cancelRequestedAt: null, attemptCount } })` so simultaneous workers cannot claim the same job.
- **Fencing Against Zombie Workers:** Every stage transition, progress write, failure handler, and completion checks that `worker_id` matches the active lease and `cancel_requested_at IS NULL`. A slow/stale worker whose lease expired cannot overwrite a reclaimed or cancelled job (`StaleWorkerLeaseError`).

---

## 4. Failure Categorisation, Bounded Retries & Timeouts

All failures are categorized by [`lib/jobs/errors.ts`](../lib/jobs/errors.ts):

| Category | Examples | Retryable? | Backoff Behavior |
|---|---|---|---|
| `TRANSIENT` | `ECONNRESET`, `429`, `502/503/504`, `WORKER_LEASE_EXPIRED` | Yes (up to `max_attempts`) | Exponential `min(maxDelayMs, base * 2^(attempt-1)) + jitter` persisted to `next_run_at` |
| `TIMEOUT` | `JOB_TIMEOUT`, `STAGE_TIMEOUT`, `PAGE_NAVIGATION_TIMEOUT`, `AI_TIMEOUT` | Yes (up to `max_attempts`) | Bounded exponential backoff; marks `FAILED` once `attemptCount >= maxAttempts` |
| `PERMANENT` | `SSRF_VIOLATION`, `DNS_NXDOMAIN`, HTTP `400/401/403/404`, validation error | **Never** (`retryable: false`) | Immediately terminal `FAILED` on attempt 1 |
| `CANCELLED` | Owner cancelled job | **Never** | Transitions to `CANCELLED`, stops active work via `AbortSignal` |
| `INTERNAL` | Unclassified programming exception | **Never** | Immediately terminal `FAILED` (prevents infinite retry loops) |

---

## 5. Real Completed-Work Progress Reporting

Progress (`progressCompletedUnits`, `progressTotalUnits`, `progressPercent`) is calculated strictly from discrete completed work units in [`lib/jobs/progress.ts`](../lib/jobs/progress.ts):

$$\text{totalUnits} = 1\text{ (preflight)} + P \times (1\text{ page DOM} + V\text{ viewports}) + 2\text{ (AI + blueprint)}$$

While running, `progressPercent` is capped at `99%` and only reaches `100%` inside the atomic completion transaction (`completeJobIdempotently`). Duplicate completion deliveries for an already-completed job return `deduplicated: true` without re-writing events or failing transitions.

---

## 6. Status Delivery Mechanism: Why Adaptive HTTP Polling Was Chosen

We evaluated **Adaptive Authenticated HTTP Polling** (`GET /api/jobs/[id]/status`) vs **Server-Sent Events (SSE)** / WebSockets:

- **Deployment & Scale Fit:** RebuildIQ's Next.js web tier runs statelessly (compatible with Vercel serverless functions, horizontal containers, and Supabase Edge/Postgres) while jobs typically finish in 10–180 seconds at initial/growth scale (500–50,000 jobs/month).
- **Operational Reliability:** Long-lived SSE streams across stateless serverless platforms hit execution duration caps (10–60s) and require dedicated sticky connections or a Redis Pub/Sub broker just to fan out DB changes.
- **Efficiency with Adaptive Polling:** `GET /api/jobs/[id]/status` performs indexed primary-key ownership lookups (`(id, user_id)`), returns `Cache-Control: private, no-store`, supports incremental event cursors (`?after=<ISO8601>`), returns server-guided `pollAfterMs` (`1500ms` active, `2500ms` queued, `0` terminal), and stops automatically once the job enters `COMPLETED`, `FAILED`, or `CANCELLED`.

---

## 7. Quotas, Resource Limits, Crash Recovery & Metrics

- **Per-User Quotas (`lib/jobs/quotas.ts`):**
  - `MAX_ACTIVE_JOBS_PER_USER` (default `5`): caps non-terminal jobs per user (`429 QUOTA_EXCEEDED` with `Retry-After`).
  - `MAX_JOBS_PER_USER_PER_DAY` (default `25`): rolling 24h job creation quota.
  - `MAX_CONCURRENT_JOBS_PER_USER` (default `2`): fair-queue cap enforced during worker claims so one tenant cannot starve others.
- **Worker Concurrency:** `MAX_CONCURRENT_BROWSER_JOBS` (default `2`) caps simultaneous active executions per worker process.
- **Crash Recovery:** On startup (`WorkerRunner.start()`) and every `WORKER_RECOVERY_INTERVAL_MS`, `recoverStaleJobs()` reclaims jobs whose `lease_expires_at < now()` or `deadline_at < now()`. Graceful `SIGTERM`/`SIGINT` triggers `releaseWorkerLease()` if an in-flight job misses the drain deadline.
- **Operational Observability:** Structured JSON logs via `lib/logger` (with secret redaction), per-job `job_events` + `job_audit_logs`, and runtime counters/latencies/queue depth exposed at `GET /api/jobs/metrics`.
