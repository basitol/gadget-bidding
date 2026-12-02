-- Buy-now takes the ₦1,000 commitment like a bid (owner, 2026-12-02). Its bid is marked so a
-- buyer who doesn't pay sends the listing back to the seller instead of to earlier bidders.
ALTER TABLE "bids" ADD COLUMN "is_buy_now" BOOLEAN NOT NULL DEFAULT false;

-- Phones each account used the app on (sha256 of the app's install id). A bid from the seller's
-- own phone is refused; accounts sharing a phone are flagged for admins.
CREATE TABLE "user_devices" (
  "user_id" UUID NOT NULL,
  "device_hash" VARCHAR(64) NOT NULL,
  "first_seen_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "last_seen_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "user_devices_pkey" PRIMARY KEY ("user_id", "device_hash")
);

CREATE INDEX "idx_user_devices_hash" ON "user_devices"("device_hash");

ALTER TABLE "user_devices" ADD CONSTRAINT "user_devices_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
