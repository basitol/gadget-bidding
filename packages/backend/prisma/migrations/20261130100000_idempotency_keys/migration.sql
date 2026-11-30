-- Idempotency keys for money POSTs (ROADMAP #25): wallet fund/withdraw, order pay, bids, buy-now,
-- missed-payment fee. The app sends an Idempotency-Key header once per action and reuses it on a
-- retry. The first request claims the key here (unique per user), its response is stored when it
-- answers, and a retry with the same key gets that response back without acting again.
-- Same key + different request = 422; same key while the first is still running = 409.
-- Rows expire after 24 h and are deleted by the job tick.
CREATE TABLE "idempotency_keys" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "key" VARCHAR(255) NOT NULL,
  "scope" VARCHAR(50) NOT NULL,
  "request_hash" VARCHAR(64) NOT NULL,
  "status" VARCHAR(20) NOT NULL DEFAULT 'in_progress',
  "response_status" INTEGER,
  "response_body" TEXT,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completed_at" TIMESTAMP(6),
  "expires_at" TIMESTAMP(6) NOT NULL,
  CONSTRAINT "idempotency_keys_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "idempotency_keys_status_check" CHECK ("status" IN ('in_progress', 'completed')),
  -- A completed key always has the response to replay.
  CONSTRAINT "idempotency_keys_completed_check" CHECK (
    "status" <> 'completed' OR ("response_status" IS NOT NULL AND "response_body" IS NOT NULL)
  )
);

CREATE UNIQUE INDEX "idempotency_keys_user_key" ON "idempotency_keys"("user_id", "key");
CREATE INDEX "idx_idempotency_keys_expires" ON "idempotency_keys"("expires_at");

ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
