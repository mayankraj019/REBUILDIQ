-- AlterTable: Add durable background-job orchestration columns (preserving existing SQLite triggers)
ALTER TABLE "analysis_jobs" ADD COLUMN "progressCompletedUnits" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "analysis_jobs" ADD COLUMN "progressTotalUnits" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "analysis_jobs" ADD COLUMN "currentStageLabel" TEXT;
ALTER TABLE "analysis_jobs" ADD COLUMN "nextRunAt" DATETIME;
ALTER TABLE "analysis_jobs" ADD COLUMN "queuedAt" DATETIME;
ALTER TABLE "analysis_jobs" ADD COLUMN "timeoutMs" INTEGER NOT NULL DEFAULT 180000;
ALTER TABLE "analysis_jobs" ADD COLUMN "deadlineAt" DATETIME;
ALTER TABLE "analysis_jobs" ADD COLUMN "cancelRequestedAt" DATETIME;
ALTER TABLE "analysis_jobs" ADD COLUMN "errorCategory" TEXT;
ALTER TABLE "analysis_jobs" ADD COLUMN "lastErrorAt" DATETIME;

-- CreateIndex
CREATE INDEX "analysis_jobs_status_nextRunAt_createdAt_idx" ON "analysis_jobs"("status", "nextRunAt", "createdAt");
