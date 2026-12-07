import type { DurableJobStatus } from './state-machine';
import type { ClassifiedFailure, FailureCategory, RetryBackoffOptions } from '@/lib/jobs/errors';
import type { ProgressSnapshot } from '@/lib/jobs/progress';
import type { UserQuotaUsage } from '@/lib/jobs/quotas';
import type { PageExtractedEvidence } from '@/lib/inspection/evidence-schema';

export type DiscoveredPageStatus =
  | 'DISCOVERED'
  | 'QUEUED'
  | 'INSPECTING'
  | 'COMPLETED'
  | 'FAILED'
  | 'SKIPPED';

export type PromptTargetTool = 'antigravity' | 'cursor' | 'claude' | 'generic';

export type ExportFormatType =
  | 'prompts-md'
  | 'blueprint-md'
  | 'blueprint-json'
  | 'tailwind-ts'
  | 'evidence-json'
  | 'zip';

export type ExportRecordStatus = 'PENDING' | 'READY' | 'FAILED' | 'EXPIRED';

export type JobEventType =
  | 'JOB_CREATED'
  | 'STATUS_TRANSITION'
  | 'WORKER_CLAIMED'
  | 'HEARTBEAT'
  | 'STALE_RECOVERED'
  | 'PAGE_DISCOVERED'
  | 'EVIDENCE_CAPTURED'
  | 'AI_COMPLETED'
  | 'BLUEPRINT_GENERATED'
  | 'EXPORT_CREATED'
  | 'JOB_CANCELLED'
  | 'JOB_FAILED';

export interface CreateAnalysisJobInput {
  userId: string;
  targetUrl: string;
  crawlDepth?: number;
  viewports?: Array<'mobile' | 'tablet' | 'desktop'>;
  idempotencyKey?: string | null;
  initialStatus?: 'PENDING' | 'VALIDATING' | 'QUEUED';
  maxAttempts?: number;
  retentionDays?: number;
  timeoutMs?: number;
  initialCompletedUnits?: number;
  initialTotalUnits?: number;
  currentStageLabel?: string | null;
}

export interface UpsertDiscoveredPageInput {
  url: string;
  depth?: number;
  isEntryPage?: boolean;
  status?: DiscoveredPageStatus;
  httpStatus?: number | null;
  errorCode?: string | null;
}

export interface RecordScreenshotInput {
  viewportType: 'MOBILE' | 'TABLET' | 'DESKTOP';
  width: number;
  height: number;
  storageBucket?: string;
  storageKey: string;
  fileHash: string;
  fileSizeBytes: number;
  mimeType?: string;
}

export interface RecordPageEvidenceInput {
  discoveredPageId?: string | null;
  pageUrl: string;
  pageTitle: string;
  metaTags: Record<string, unknown>;
  domStructure: unknown;
  computedTypography: unknown;
  computedColors: unknown;
  computedSpacing: unknown;
  detectedComponents: unknown;
  domNodeCount: number;
  domSnapshotStorageKey?: string | null;
  screenshots?: RecordScreenshotInput[];
  eventIdempotencyKey?: string;
  structuredEvidence?: PageExtractedEvidence;
}

export interface ImplementationPromptInput {
  phaseNumber: number;
  targetTool?: PromptTargetTool;
  title: string;
  objective: string;
  promptMarkdown: string;
  isEditedByUser?: boolean;
}

export interface SaveAnalysisAndBlueprintInput {
  provider: 'gemini' | 'mock';
  modelName: string;
  architectureSummary: string;
  detectedPatterns: unknown;
  designTokenSummary: unknown;
  evidenceCoverage: unknown;
  confidenceScore?: number | null;
  rawArtifactStorageKey?: string | null;
  blueprintVersion?: string;
  designSystemSpec: unknown;
  componentArchitecture: unknown;
  stateInteractions: unknown;
  recommendedStack: unknown;
  blueprintStorageKey?: string | null;
  prompts: ImplementationPromptInput[];
  markCompleted?: boolean;
}

export interface RecordExportInput {
  format: ExportFormatType;
  storageKey?: string | null;
  fileHash?: string | null;
  fileSizeBytes?: number | null;
  status?: ExportRecordStatus;
  expiresInDays?: number;
}

export interface DeletedJobStorageCleanup {
  deletedJobId: string;
  storageKeysToRemove: string[];
}

export interface RetentionPurgeSummary {
  expiredExportsDeleted: number;
  expiredJobsDeleted: number;
  storageKeysToRemove: string[];
}

export interface JobStatusTransitionOptions {
  workerId?: string | null;
  progressPercent?: number;
  progressCompletedUnits?: number;
  progressTotalUnits?: number;
  currentStageLabel?: string | null;
  errorCategory?: FailureCategory | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  durationMs?: number | null;
  nextRunAt?: Date | null;
  message?: string;
  eventIdempotencyKey?: string;
  metadata?: Record<string, unknown>;
}

export interface ClaimJobOptions {
  now?: Date;
  maxConcurrentPerUser?: number;
}

export interface HeartbeatResult {
  alive: boolean;
  cancelRequested: boolean;
  currentStatus: string | null;
}

export interface WorkerProgressUpdate {
  completedUnits: number;
  totalUnits: number;
  stageLabel?: string;
  status?: DurableJobStatus;
  message?: string;
}

export interface HandleFailureOptions extends RetryBackoffOptions {
  now?: Date;
  durationMs?: number | null;
}

export interface FailureResolutionResult {
  action: 'RETRIED' | 'FAILED' | 'CANCELLED' | 'STALE_LEASE';
  job: any | null;
  retryDelayMs?: number;
  nextRunAt?: Date | null;
}

export interface RecoverStaleJobsOptions {
  now?: Date;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export interface RecoverStaleJobsSummary {
  requeued: number;
  failed: number;
  cancelled?: number;
}

export interface QueueDepthCounts {
  pending: number;
  validating: number;
  queuedReady: number;
  queuedDelayed: number;
  running: number;
  completed: number;
  failed: number;
  cancelled: number;
}

export interface JobStatusSnapshot {
  job: {
    id: string;
    targetUrl: string;
    normalizedDomain: string;
    status: DurableJobStatus;
    attemptCount: number;
    maxAttempts: number;
    workerId: string | null;
    nextRunAt: string | null;
    timeoutMs: number;
    deadlineAt: string | null;
    errorCategory: FailureCategory | null;
    errorCode: string | null;
    errorMessage: string | null;
    durationMs: number | null;
    createdAt: string;
    queuedAt: string | null;
    startedAt: string | null;
    completedAt: string | null;
    cancelledAt: string | null;
    cancelRequestedAt: string | null;
    cancellationReason: string | null;
    updatedAt: string;
  };
  progress: ProgressSnapshot;
  recentEvents: Array<{
    id: string;
    eventType: string;
    fromStatus: string | null;
    toStatus: string | null;
    attemptNumber: number;
    message: string;
    metadata: unknown;
    createdAt: string;
  }>;
  auditLogs: Array<{
    id: string;
    stage: string;
    level: string;
    message: string;
    timestamp: string;
  }>;
}

export interface JobLifecycleRepository {
  createJob(input: CreateAnalysisJobInput): Promise<{ job: any; deduplicated: boolean }>;
  transitionJobStatus(
    jobId: string,
    userId: string,
    toStatus: DurableJobStatus,
    options?: JobStatusTransitionOptions
  ): Promise<any>;
  cancelJob(jobId: string, userId: string, reason?: string): Promise<any>;
  claimNextQueuedJob(
    workerId: string,
    leaseDurationMs?: number,
    options?: ClaimJobOptions
  ): Promise<any | null>;
  recoverStaleJobs(
    nowOrOptions?: Date | RecoverStaleJobsOptions
  ): Promise<RecoverStaleJobsSummary>;
  deleteJobForUser(jobId: string, userId: string): Promise<DeletedJobStorageCleanup>;
  purgeExpiredRetentionData(now?: Date): Promise<RetentionPurgeSummary>;
}

export interface JobOrchestrationRepository extends JobLifecycleRepository {
  findJobByIdempotencyKey(userId: string, idempotencyKey: string): Promise<any | null>;
  listJobsForUser(userId: string): Promise<any[]>;
  requireOwnedJobBundle(jobId: string, userId: string): Promise<any>;
  getUserQuotaUsage(userId: string, now?: Date): Promise<UserQuotaUsage>;
  getJobStatusSnapshot(
    jobId: string,
    userId: string,
    afterTimestamp?: string | null
  ): Promise<JobStatusSnapshot>;
  getOrchestrationQueueCounts(userId?: string): Promise<QueueDepthCounts>;
  heartbeatJob(
    jobId: string,
    workerId: string,
    extendLeaseMs?: number
  ): Promise<boolean>;
  checkWorkerLeaseAndCancellation(
    jobId: string,
    workerId: string
  ): Promise<HeartbeatResult>;
  transitionWorkerStage(
    jobId: string,
    workerId: string,
    toStatus: DurableJobStatus,
    options?: JobStatusTransitionOptions
  ): Promise<any>;
  updateWorkerProgress(
    jobId: string,
    workerId: string,
    update: WorkerProgressUpdate
  ): Promise<any>;
  upsertDiscoveredPage(
    jobId: string,
    userId: string,
    input: UpsertDiscoveredPageInput
  ): Promise<any>;
  recordPageEvidenceAndScreenshots(
    jobId: string,
    userId: string,
    input: RecordPageEvidenceInput
  ): Promise<any>;
  saveAnalysisResultsAndBlueprint(
    jobId: string,
    userId: string,
    input: SaveAnalysisAndBlueprintInput
  ): Promise<any>;
  completeJobIdempotently(
    jobId: string,
    userId: string,
    workerId: string,
    input: SaveAnalysisAndBlueprintInput & { durationMs?: number }
  ): Promise<{ analysisResult: any; blueprint: any; job: any; deduplicated: boolean }>;
  recordFailureAndScheduleRetryOrFail(
    jobId: string,
    workerId: string | null,
    failure: ClassifiedFailure,
    options?: HandleFailureOptions
  ): Promise<FailureResolutionResult>;
  releaseWorkerLease(jobId: string, workerId: string, reason?: string): Promise<boolean>;
}
