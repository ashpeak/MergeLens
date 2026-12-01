-- Forward-only transactional outbox. Outbox intent and webhook event commit atomically.
CREATE TABLE "analysis_enqueue_intents" (
  "id" UUID NOT NULL,
  "delivery_id" TEXT NOT NULL,
  "job_id" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "next_attempt_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lease_token" UUID,
  "lease_expires_at" TIMESTAMP(3),
  "enqueued_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "analysis_enqueue_intents_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "analysis_enqueue_intents_delivery_id_key"
  ON "analysis_enqueue_intents"("delivery_id");
CREATE INDEX "analysis_enqueue_intents_pending_idx"
  ON "analysis_enqueue_intents"("status", "next_attempt_at", "lease_expires_at");

ALTER TABLE "analysis_enqueue_intents" ADD CONSTRAINT "analysis_enqueue_intents_delivery_id_fkey"
  FOREIGN KEY ("delivery_id") REFERENCES "webhook_events"("github_delivery_id")
  ON DELETE CASCADE ON UPDATE CASCADE;
