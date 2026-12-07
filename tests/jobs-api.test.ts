import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { POST as jobsCreateHandler, GET as jobsListHandler } from '../app/api/jobs/route';
import { GET as jobStatusHandler } from '../app/api/jobs/[id]/status/route';
import { POST as jobCancelHandler } from '../app/api/jobs/[id]/cancel/route';
import { GET as jobsMetricsHandler } from '../app/api/jobs/metrics/route';
import * as routeClientModule from '../lib/supabase/route';
import { resetRateLimitStore } from '../lib/security/rate-limit';
import { orchestrationMetrics } from '../lib/jobs';

const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const JOB_1 = '11111111-1111-4111-8111-111111111111';

interface MockDbRow {
  [key: string]: any;
}

function createInMemorySupabaseForUser(
  authUserId: string | null,
  state: {
    jobs: MockDbRow[];
    pages: MockDbRow[];
    events: MockDbRow[];
    logs: MockDbRow[];
  }
) {
  const applyFilters = (rows: MockDbRow[], filters: Array<(r: MockDbRow) => boolean>) =>
    rows.filter((r) => filters.every((f) => f(r)));

  const buildQuery = (table: string) => {
    const filters: Array<(r: MockDbRow) => boolean> = [];
    let isCountHead = false;
    let pendingInsert: MockDbRow | null = null;
    let pendingUpdate: MockDbRow | null = null;

    const getCollection = (): MockDbRow[] => {
      switch (table) {
        case 'analysis_jobs':
          return state.jobs;
        case 'discovered_pages':
          return state.pages;
        case 'job_events':
          return state.events;
        case 'job_audit_logs':
          return state.logs;
        default:
          return [];
      }
    };

    const resolveRows = () => {
      if (pendingInsert) {
        const col = getCollection();
        const nowIso = new Date().toISOString();
        const row: MockDbRow = {
          id: pendingInsert.id ?? JOB_1,
          attempt_count: 0,
          max_attempts: 3,
          progress_percent: 0,
          progress_completed_units: 0,
          progress_total_units: 6,
          timeout_ms: 180_000,
          worker_id: null,
          next_run_at: null,
          deadline_at: null,
          queued_at: null,
          started_at: null,
          completed_at: null,
          cancelled_at: null,
          cancel_requested_at: null,
          cancellation_reason: null,
          error_category: null,
          error_code: null,
          error_message: null,
          duration_ms: null,
          created_at: nowIso,
          updated_at: nowIso,
          ...pendingInsert,
        };
        col.push(row);
        return { data: [row], error: null, count: 1 };
      }

      if (pendingUpdate) {
        const matched = applyFilters(getCollection(), filters);
        for (const r of matched) {
          Object.assign(r, pendingUpdate, { updated_at: new Date().toISOString() });
        }
        return { data: matched, error: null, count: matched.length };
      }

      const matched = applyFilters(getCollection(), filters);
      return { data: isCountHead ? null : matched, error: null, count: matched.length };
    };

    const builder: any = {
      select: (_cols?: string, opts?: { count?: string; head?: boolean }) => {
        if (opts?.head) isCountHead = true;
        return builder;
      },
      insert: (payload: MockDbRow) => {
        pendingInsert = payload;
        return builder;
      },
      upsert: (payload: MockDbRow) => {
        const col = getCollection();
        col.push({ id: `up-${col.length + 1}`, created_at: new Date().toISOString(), ...payload });
        return builder;
      },
      update: (payload: MockDbRow) => {
        pendingUpdate = payload;
        return builder;
      },
      eq: (col: string, val: unknown) => {
        filters.push((r) => r[col] === val);
        return builder;
      },
      in: (col: string, vals: unknown[]) => {
        filters.push((r) => vals.includes(r[col]));
        return builder;
      },
      gte: (col: string, val: string) => {
        filters.push((r) => String(r[col] ?? '') >= val);
        return builder;
      },
      gt: (col: string, val: string) => {
        filters.push((r) => String(r[col] ?? '') > val);
        return builder;
      },
      or: () => builder,
      order: () => builder,
      limit: () => builder,
      single: async () => {
        const res = resolveRows();
        return { data: res.data?.[0] ?? null, error: res.error };
      },
      maybeSingle: async () => {
        const res = resolveRows();
        return { data: res.data?.[0] ?? null, error: res.error };
      },
      then: (onFulfilled: (v: any) => any) => {
        return Promise.resolve(resolveRows()).then(onFulfilled);
      },
    };
    return builder;
  };

  return {
    auth: {
      getUser: vi.fn().mockResolvedValue(
        authUserId
          ? {
              data: {
                user: {
                  id: authUserId,
                  email: `${authUserId}@rebuildiq.test`,
                  created_at: '2026-12-07T00:00:00.000Z',
                  email_confirmed_at: '2026-12-07T00:00:00.000Z',
                },
              },
              error: null,
            }
          : { data: { user: null }, error: { message: 'Missing JWT' } }
      ),
    },
    from: vi.fn((table: string) => {
      if (table === 'users') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: vi.fn().mockResolvedValue({
                data: authUserId
                  ? {
                      id: authUserId,
                      email: `${authUserId}@rebuildiq.test`,
                      name: 'Test User',
                      role: 'USER',
                      deleted_at: null,
                    }
                  : null,
                error: null,
              }),
            }),
          }),
        };
      }
      return buildQuery(table);
    }),
  };
}

describe('Background Job HTTP APIs (/api/jobs, /status, /cancel, /metrics)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetRateLimitStore();
    orchestrationMetrics.reset();
  });

  it('rejects unauthenticated requests to list, submit, status, cancel, and metrics with 401', async () => {
    vi.spyOn(routeClientModule, 'createSupabaseRouteClient').mockReturnValue({
      supabase: createInMemorySupabaseForUser(null, {
        jobs: [],
        pages: [],
        events: [],
        logs: [],
      }) as any,
      applyAuthResponseHeaders: (r) => r,
    });

    expect((await jobsListHandler(new NextRequest('http://localhost:3000/api/jobs'))).status).toBe(401);
    expect(
      (
        await jobsCreateHandler(
          new NextRequest('http://localhost:3000/api/jobs', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ targetUrl: 'https://example.com' }),
          })
        )
      ).status
    ).toBe(401);
    expect(
      (
        await jobStatusHandler(
          new NextRequest(`http://localhost:3000/api/jobs/${JOB_1}/status`),
          { params: Promise.resolve({ id: JOB_1 }) }
        )
      ).status
    ).toBe(401);
    expect(
      (
        await jobCancelHandler(
          new NextRequest(`http://localhost:3000/api/jobs/${JOB_1}/cancel`, { method: 'POST' }),
          { params: Promise.resolve({ id: JOB_1 }) }
        )
      ).status
    ).toBe(401);
    expect(
      (await jobsMetricsHandler(new NextRequest('http://localhost:3000/api/jobs/metrics'))).status
    ).toBe(401);
  });

  it('submits jobs non-blockingly (201), deduplicates idempotent retries (200), polls status, cancels, and returns metrics', async () => {
    const dbState = {
      jobs: [] as MockDbRow[],
      pages: [] as MockDbRow[],
      events: [] as MockDbRow[],
      logs: [] as MockDbRow[],
    };

    vi.spyOn(routeClientModule, 'createSupabaseRouteClient').mockImplementation(() => ({
      supabase: createInMemorySupabaseForUser(USER_A, dbState) as any,
      applyAuthResponseHeaders: (r) => r,
    }));

    // 1. Submit new analysis job -> 201 Created immediately in QUEUED state
    const createRes = await jobsCreateHandler(
      new NextRequest('http://localhost:3000/api/jobs', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'api-create-001',
        },
        body: JSON.stringify({
          targetUrl: 'https://example.com',
          crawlDepth: 1,
          viewports: ['desktop', 'mobile'],
        }),
      })
    );
    expect(createRes.status).toBe(201);
    const createPayload = await createRes.json();
    expect(createPayload.success).toBe(true);
    expect(createPayload.data.deduplicated).toBe(false);
    expect(createPayload.data.job.status).toBe('QUEUED');
    expect(createPayload.data.queue.statusUrl).toBe(`/api/jobs/${JOB_1}/status`);
    expect(createPayload.data.queue.pollingStrategy).toBe('adaptive-http-polling');

    // 2. Duplicate submission returns 200 OK with deduplicated: true
    const dupRes = await jobsCreateHandler(
      new NextRequest('http://localhost:3000/api/jobs', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'api-create-001',
        },
        body: JSON.stringify({ targetUrl: 'https://example.com' }),
      })
    );
    expect(dupRes.status).toBe(200);
    expect((await dupRes.json()).data.deduplicated).toBe(true);

    // 3. Authenticated polling endpoint returns real progress units + no-store headers
    const statusRes = await jobStatusHandler(
      new NextRequest(`http://localhost:3000/api/jobs/${JOB_1}/status`),
      { params: Promise.resolve({ id: JOB_1 }) }
    );
    expect(statusRes.status).toBe(200);
    expect(statusRes.headers.get('cache-control')).toContain('no-store');
    const statusPayload = await statusRes.json();
    expect(statusPayload.data.job.status).toBe('QUEUED');
    expect(statusPayload.data.progress.completedUnits).toBe(1);
    expect(statusPayload.data.progress.totalUnits).toBe(6);

    // 4. Metrics endpoint exposes user quota usage and runtime counters
    const metricsRes = await jobsMetricsHandler(
      new NextRequest('http://localhost:3000/api/jobs/metrics')
    );
    expect(metricsRes.status).toBe(200);
    const metricsPayload = await metricsRes.json();
    expect(metricsPayload.data.quota.usage.activeJobs).toBe(1);
    expect(metricsPayload.data.runtimeMetrics.counters.jobsSubmitted).toBe(1);
    expect(metricsPayload.data.runtimeMetrics.counters.jobsDeduplicated).toBe(1);

    // 5. Cross-tenant status & cancel requests from USER_B return 404 (not 403/leak)
    vi.spyOn(routeClientModule, 'createSupabaseRouteClient').mockImplementation(() => ({
      supabase: createInMemorySupabaseForUser(USER_B, dbState) as any,
      applyAuthResponseHeaders: (r) => r,
    }));

    const foreignStatus = await jobStatusHandler(
      new NextRequest(`http://localhost:3000/api/jobs/${JOB_1}/status`),
      { params: Promise.resolve({ id: JOB_1 }) }
    );
    expect(foreignStatus.status).toBe(404);

    const foreignCancel = await jobCancelHandler(
      new NextRequest(`http://localhost:3000/api/jobs/${JOB_1}/cancel`, { method: 'POST' }),
      { params: Promise.resolve({ id: JOB_1 }) }
    );
    expect(foreignCancel.status).toBe(404);

    // 6. Owner (USER_A) cancels job cleanly -> 200 CANCELLED
    vi.spyOn(routeClientModule, 'createSupabaseRouteClient').mockImplementation(() => ({
      supabase: createInMemorySupabaseForUser(USER_A, dbState) as any,
      applyAuthResponseHeaders: (r) => r,
    }));

    const cancelRes = await jobCancelHandler(
      new NextRequest(`http://localhost:3000/api/jobs/${JOB_1}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'Changed URL' }),
      }),
      { params: Promise.resolve({ id: JOB_1 }) }
    );
    expect(cancelRes.status).toBe(200);
    expect((await cancelRes.json()).data.job.status).toBe('CANCELLED');

    // 7. Cancelling an already COMPLETED job returns 409 INVALID_STATE_TRANSITION
    dbState.jobs[0].status = 'COMPLETED';
    const invalidCancelRes = await jobCancelHandler(
      new NextRequest(`http://localhost:3000/api/jobs/${JOB_1}/cancel`, { method: 'POST' }),
      { params: Promise.resolve({ id: JOB_1 }) }
    );
    expect(invalidCancelRes.status).toBe(409);
    expect((await invalidCancelRes.json()).error.code).toBe('INVALID_STATE_TRANSITION');
  });

  it('enforces per-user quota (429) and blocks private SSRF targets (400)', async () => {
    const existingActiveJobs = Array.from({ length: 5 }, (_, i) => ({
      id: `00000000-0000-4000-8000-00000000000${i + 1}`,
      user_id: USER_A,
      status: 'QUEUED',
      created_at: new Date().toISOString(),
    }));

    vi.spyOn(routeClientModule, 'createSupabaseRouteClient').mockReturnValue({
      supabase: createInMemorySupabaseForUser(USER_A, {
        jobs: existingActiveJobs,
        pages: [],
        events: [],
        logs: [],
      }) as any,
      applyAuthResponseHeaders: (r) => r,
    });

    // SSRF target -> 400 SSRF_VIOLATION
    const ssrfRes = await jobsCreateHandler(
      new NextRequest('http://localhost:3000/api/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetUrl: 'http://127.0.0.1:8080/admin' }),
      })
    );
    expect(ssrfRes.status).toBe(400);
    expect((await ssrfRes.json()).error.code).toBe('SSRF_VIOLATION');

    // Over active quota (5/5) -> 429 QUOTA_EXCEEDED with Retry-After
    const quotaRes = await jobsCreateHandler(
      new NextRequest('http://localhost:3000/api/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetUrl: 'https://example.com' }),
      })
    );
    expect(quotaRes.status).toBe(429);
    expect(quotaRes.headers.get('retry-after')).toBeDefined();
    expect((await quotaRes.json()).error.code).toBe('QUOTA_EXCEEDED');
  });
});
