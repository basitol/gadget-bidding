-- Owner's rule (2026-11-28): after a missed payment the ₦1,000 bid commitment is kept AND the buyer
-- pays a ₦5,000 fee (from their wallet) before they can bid again. One fee per missed payment;
-- bidding stays blocked while any is unpaid. The 3-misses-in-90-days 30-day pause still applies.
-- Misses recorded before this rule carry no fee (fee_amount 0).
ALTER TABLE "missed_payments" ADD COLUMN "fee_amount" DECIMAL(15, 2) NOT NULL DEFAULT 0;
ALTER TABLE "missed_payments" ADD COLUMN "fee_paid_at" TIMESTAMP(6);
ALTER TABLE "missed_payments" ADD COLUMN "fee_reference" VARCHAR(100);
ALTER TABLE "missed_payments" ADD CONSTRAINT "missed_payments_fee_amount_check" CHECK ("fee_amount" >= 0);

-- Every bid checks "does this buyer owe a fee?"
CREATE INDEX "idx_missed_payments_fee_due" ON "missed_payments" ("user_id")
  WHERE "fee_amount" > 0 AND "fee_paid_at" IS NULL;
