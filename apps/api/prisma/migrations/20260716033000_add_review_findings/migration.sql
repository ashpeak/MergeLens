CREATE TABLE "review_findings" (
  "id" UUID NOT NULL,
  "analysis_run_id" UUID NOT NULL,
  "code" TEXT NOT NULL,
  "severity" TEXT NOT NULL,
  "category" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "impact" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "line" INTEGER NOT NULL,
  "evidence" TEXT NOT NULL,
  "recommendation" TEXT NOT NULL,
  "suggested_patch" TEXT,
  "agent_prompt" TEXT NOT NULL,
  "fingerprint" TEXT NOT NULL,
  "confidence" DOUBLE PRECISION NOT NULL,
  "source" TEXT NOT NULL DEFAULT 'deterministic',
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "review_findings_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "review_findings_analysis_run_id_fingerprint_key"
ON "review_findings"("analysis_run_id", "fingerprint");

CREATE INDEX "review_findings_analysis_run_id_idx"
ON "review_findings"("analysis_run_id");

CREATE INDEX "review_findings_fingerprint_idx"
ON "review_findings"("fingerprint");

CREATE INDEX "review_findings_severity_idx"
ON "review_findings"("severity");

CREATE INDEX "review_findings_category_idx"
ON "review_findings"("category");

CREATE INDEX "review_findings_path_idx"
ON "review_findings"("path");

ALTER TABLE "review_findings"
ADD CONSTRAINT "review_findings_analysis_run_id_fkey"
FOREIGN KEY ("analysis_run_id") REFERENCES "analysis_runs"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
