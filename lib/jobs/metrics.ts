export interface LatencyStats {
  count: number;
  avgMs: number;
  p95Ms: number;
  maxMs: number;
}

export interface OrchestrationCounters {
  jobsSubmitted: number;
  jobsDeduplicated: number;
  jobsQuotaRejected: number;
  jobsClaimed: number;
  jobsCompleted: number;
  jobsIdempotentCompletions: number;
  jobsRetried: number;
  jobsFailedTransient: number;
  jobsFailedPermanent: number;
  jobsFailedInternal: number;
  jobsTimedOut: number;
  jobsCancelled: number;
  jobsRecoveredFromCrash: number;
  duplicateClaimsPrevented: number;
  staleLeasesRejected: number;
}

export interface OrchestrationMetricsSnapshot {
  collectedSince: string;
  counters: OrchestrationCounters;
  latencies: {
    queueWaitMs: LatencyStats;
    executionDurationMs: LatencyStats;
  };
  workerRuntime: {
    activeWorkers: number;
    activeInFlightJobs: number;
  };
}

const MAX_LATENCY_SAMPLES = 500;

function computeLatencyStats(samples: number[]): LatencyStats {
  if (samples.length === 0) {
    return { count: 0, avgMs: 0, p95Ms: 0, maxMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  return {
    count: sorted.length,
    avgMs: Math.round(sum / sorted.length),
    p95Ms: sorted[p95Idx],
    maxMs: sorted[sorted.length - 1],
  };
}

class OrchestrationMetricsCollector {
  private collectedSince = new Date().toISOString();
  private counters: OrchestrationCounters = {
    jobsSubmitted: 0,
    jobsDeduplicated: 0,
    jobsQuotaRejected: 0,
    jobsClaimed: 0,
    jobsCompleted: 0,
    jobsIdempotentCompletions: 0,
    jobsRetried: 0,
    jobsFailedTransient: 0,
    jobsFailedPermanent: 0,
    jobsFailedInternal: 0,
    jobsTimedOut: 0,
    jobsCancelled: 0,
    jobsRecoveredFromCrash: 0,
    duplicateClaimsPrevented: 0,
    staleLeasesRejected: 0,
  };
  private queueWaitSamples: number[] = [];
  private executionDurationSamples: number[] = [];
  private activeWorkers = 0;
  private activeInFlightJobs = 0;

  increment(counter: keyof OrchestrationCounters, delta = 1): void {
    this.counters[counter] += delta;
  }

  recordQueueWait(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.queueWaitSamples.push(Math.round(ms));
    if (this.queueWaitSamples.length > MAX_LATENCY_SAMPLES) {
      this.queueWaitSamples.shift();
    }
  }

  recordExecutionDuration(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.executionDurationSamples.push(Math.round(ms));
    if (this.executionDurationSamples.length > MAX_LATENCY_SAMPLES) {
      this.executionDurationSamples.shift();
    }
  }

  setWorkerRuntime(activeWorkers: number, activeInFlightJobs: number): void {
    this.activeWorkers = Math.max(0, activeWorkers);
    this.activeInFlightJobs = Math.max(0, activeInFlightJobs);
  }

  snapshot(): OrchestrationMetricsSnapshot {
    return {
      collectedSince: this.collectedSince,
      counters: { ...this.counters },
      latencies: {
        queueWaitMs: computeLatencyStats(this.queueWaitSamples),
        executionDurationMs: computeLatencyStats(this.executionDurationSamples),
      },
      workerRuntime: {
        activeWorkers: this.activeWorkers,
        activeInFlightJobs: this.activeInFlightJobs,
      },
    };
  }

  reset(): void {
    this.collectedSince = new Date().toISOString();
    for (const key of Object.keys(this.counters) as Array<keyof OrchestrationCounters>) {
      this.counters[key] = 0;
    }
    this.queueWaitSamples = [];
    this.executionDurationSamples = [];
    this.activeWorkers = 0;
    this.activeInFlightJobs = 0;
  }
}

export const orchestrationMetrics = new OrchestrationMetricsCollector();
