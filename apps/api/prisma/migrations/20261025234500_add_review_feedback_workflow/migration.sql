-- Forward-only scoped dismissal and durable feedback response intent.
CREATE TABLE "review_finding_dismissals" (
  "id" UUID NOT NULL,
  "repository_id" UUID NOT NULL,
  "pull_request_number" INTEGER NOT NULL,
  "fingerprint" VARCHAR(200) NOT NULL,
  "dismissed_by" VARCHAR(100) NOT NULL,
  "source_comment_id" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "review_finding_dismissals_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "review_dismissal_unique_key" ON "review_finding_dismissals"
  ("repository_id", "pull_request_number", "fingerprint");
CREATE INDEX "review_dismissal_scope_idx" ON "review_finding_dismissals"
  ("repository_id", "pull_request_number");

CREATE TABLE "review_feedback_replies" (
  "id" UUID NOT NULL,
  "delivery_id" TEXT NOT NULL,
  "repository_id" UUID NOT NULL,
  "github_installation_id" BIGINT NOT NULL,
  "owner" VARCHAR(100) NOT NULL,
  "repo" VARCHAR(100) NOT NULL,
  "pull_request_number" INTEGER NOT NULL,
  "kind" VARCHAR(16) NOT NULL,
  "fingerprint" VARCHAR(200) NOT NULL,
  "reply_body" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "lease_token" UUID,
  "lease_expires_at" TIMESTAMP(3),
  "retry_after" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "github_reply_id" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "review_feedback_replies_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "review_feedback_replies_delivery_id_key" ON "review_feedback_replies" ("delivery_id");
CREATE INDEX "review_feedback_reply_recovery_idx" ON "review_feedback_replies"
  ("status", "retry_after", "lease_expires_at");
