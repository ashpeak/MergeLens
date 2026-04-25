-- CreateEnum
CREATE TYPE "analysis_status" AS ENUM ('pending', 'running', 'completed', 'failed', 'comment_failed', 'skipped');

-- CreateEnum
CREATE TYPE "risk_level" AS ENUM ('low', 'medium', 'high', 'critical');

-- CreateEnum
CREATE TYPE "file_change_status" AS ENUM ('added', 'modified', 'removed', 'renamed');

-- CreateEnum
CREATE TYPE "risk_finding_severity" AS ENUM ('low', 'medium', 'high', 'critical');

-- CreateEnum
CREATE TYPE "test_confidence" AS ENUM ('low', 'medium', 'high');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "name" TEXT,
    "email" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "installations" (
    "id" UUID NOT NULL,
    "github_installation_id" BIGINT NOT NULL,
    "user_id" UUID,
    "account_login" TEXT,
    "account_type" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "installations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "repositories" (
    "id" UUID NOT NULL,
    "github_repository_id" BIGINT NOT NULL,
    "installation_id" UUID NOT NULL,
    "owner" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "full_name" TEXT NOT NULL,
    "default_branch" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "repositories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pull_requests" (
    "id" UUID NOT NULL,
    "repository_id" UUID NOT NULL,
    "number" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT,
    "author_login" TEXT NOT NULL,
    "base_branch" TEXT NOT NULL,
    "head_branch" TEXT NOT NULL,
    "base_sha" TEXT,
    "head_sha" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "is_draft" BOOLEAN NOT NULL DEFAULT false,
    "opened_at" TIMESTAMP(3),
    "closed_at" TIMESTAMP(3),
    "merged_at" TIMESTAMP(3),
    "github_updated_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pull_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_events" (
    "id" UUID NOT NULL,
    "github_delivery_id" TEXT NOT NULL,
    "github_event" TEXT NOT NULL,
    "action" TEXT,
    "repository_id" UUID,
    "pull_request_id" UUID,
    "payload" JSONB NOT NULL,
    "processed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "analysis_runs" (
    "id" UUID NOT NULL,
    "pull_request_id" UUID NOT NULL,
    "status" "analysis_status" NOT NULL DEFAULT 'pending',
    "head_sha" TEXT NOT NULL,
    "base_sha" TEXT,
    "risk_score" INTEGER,
    "risk_level" "risk_level",
    "report_json" JSONB,
    "github_comment_id" TEXT,
    "error_message" TEXT,
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "failed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "analysis_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "file_changes" (
    "id" UUID NOT NULL,
    "analysis_run_id" UUID NOT NULL,
    "path" TEXT NOT NULL,
    "previous_path" TEXT,
    "status" "file_change_status" NOT NULL,
    "additions" INTEGER NOT NULL,
    "deletions" INTEGER NOT NULL,
    "total_changes" INTEGER NOT NULL,
    "patch" TEXT,
    "is_test_file" BOOLEAN NOT NULL DEFAULT false,
    "is_config_file" BOOLEAN NOT NULL DEFAULT false,
    "is_migration_file" BOOLEAN NOT NULL DEFAULT false,
    "is_dependency_file" BOOLEAN NOT NULL DEFAULT false,
    "risk_tags" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "file_changes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "risk_findings" (
    "id" UUID NOT NULL,
    "analysis_run_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "severity" "risk_finding_severity" NOT NULL,
    "message" TEXT NOT NULL,
    "metadata" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "risk_findings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "test_recommendations" (
    "id" UUID NOT NULL,
    "analysis_run_id" UUID NOT NULL,
    "test_path" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "confidence" "test_confidence" NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "test_recommendations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "installations_github_installation_id_key" ON "installations"("github_installation_id");

-- CreateIndex
CREATE INDEX "installations_user_id_idx" ON "installations"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "repositories_github_repository_id_key" ON "repositories"("github_repository_id");

-- CreateIndex
CREATE INDEX "repositories_installation_id_idx" ON "repositories"("installation_id");

-- CreateIndex
CREATE INDEX "repositories_owner_name_idx" ON "repositories"("owner", "name");

-- CreateIndex
CREATE INDEX "pull_requests_repository_id_idx" ON "pull_requests"("repository_id");

-- CreateIndex
CREATE INDEX "pull_requests_state_idx" ON "pull_requests"("state");

-- CreateIndex
CREATE INDEX "pull_requests_head_sha_idx" ON "pull_requests"("head_sha");

-- CreateIndex
CREATE UNIQUE INDEX "pull_requests_repository_id_number_key" ON "pull_requests"("repository_id", "number");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_events_github_delivery_id_key" ON "webhook_events"("github_delivery_id");

-- CreateIndex
CREATE INDEX "webhook_events_github_event_action_idx" ON "webhook_events"("github_event", "action");

-- CreateIndex
CREATE INDEX "webhook_events_repository_id_idx" ON "webhook_events"("repository_id");

-- CreateIndex
CREATE INDEX "webhook_events_pull_request_id_idx" ON "webhook_events"("pull_request_id");

-- CreateIndex
CREATE INDEX "analysis_runs_pull_request_id_idx" ON "analysis_runs"("pull_request_id");

-- CreateIndex
CREATE INDEX "analysis_runs_status_idx" ON "analysis_runs"("status");

-- CreateIndex
CREATE INDEX "analysis_runs_risk_level_idx" ON "analysis_runs"("risk_level");

-- CreateIndex
CREATE INDEX "analysis_runs_created_at_idx" ON "analysis_runs"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "analysis_runs_pull_request_id_head_sha_key" ON "analysis_runs"("pull_request_id", "head_sha");

-- CreateIndex
CREATE INDEX "file_changes_analysis_run_id_idx" ON "file_changes"("analysis_run_id");

-- CreateIndex
CREATE INDEX "file_changes_path_idx" ON "file_changes"("path");

-- CreateIndex
CREATE INDEX "file_changes_status_idx" ON "file_changes"("status");

-- CreateIndex
CREATE INDEX "risk_findings_analysis_run_id_idx" ON "risk_findings"("analysis_run_id");

-- CreateIndex
CREATE INDEX "risk_findings_code_idx" ON "risk_findings"("code");

-- CreateIndex
CREATE INDEX "risk_findings_severity_idx" ON "risk_findings"("severity");

-- CreateIndex
CREATE INDEX "test_recommendations_analysis_run_id_idx" ON "test_recommendations"("analysis_run_id");

-- CreateIndex
CREATE INDEX "test_recommendations_test_path_idx" ON "test_recommendations"("test_path");

-- CreateIndex
CREATE INDEX "test_recommendations_confidence_idx" ON "test_recommendations"("confidence");

-- AddForeignKey
ALTER TABLE "installations" ADD CONSTRAINT "installations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repositories" ADD CONSTRAINT "repositories_installation_id_fkey" FOREIGN KEY ("installation_id") REFERENCES "installations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pull_requests" ADD CONSTRAINT "pull_requests_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "repositories"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_pull_request_id_fkey" FOREIGN KEY ("pull_request_id") REFERENCES "pull_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "analysis_runs" ADD CONSTRAINT "analysis_runs_pull_request_id_fkey" FOREIGN KEY ("pull_request_id") REFERENCES "pull_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "file_changes" ADD CONSTRAINT "file_changes_analysis_run_id_fkey" FOREIGN KEY ("analysis_run_id") REFERENCES "analysis_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "risk_findings" ADD CONSTRAINT "risk_findings_analysis_run_id_fkey" FOREIGN KEY ("analysis_run_id") REFERENCES "analysis_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "test_recommendations" ADD CONSTRAINT "test_recommendations_analysis_run_id_fkey" FOREIGN KEY ("analysis_run_id") REFERENCES "analysis_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
