-- Forward-only cross-process publication lease. No existing rows are modified.
CREATE TABLE "github_publication_leases" (
  "id" UUID NOT NULL,
  "repository_id" UUID NOT NULL,
  "pull_request_number" INTEGER NOT NULL,
  "head_sha" VARCHAR(40) NOT NULL,
  "kind" VARCHAR(64) NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "lease_token" UUID,
  "lease_expires_at" TIMESTAMP(3),
  "retry_after" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "remote_artifact_id" TEXT,
  "completed_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "github_publication_leases_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "github_pub_unique_key" ON "github_publication_leases"
  ("repository_id", "pull_request_number", "head_sha", "kind");
CREATE INDEX "github_pub_recovery_idx" ON "github_publication_leases"
  ("status", "retry_after", "lease_expires_at");
