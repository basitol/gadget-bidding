-- Hub storage (owner's rule, 2026-12-02): an item waiting at the hub for the seller to collect is
-- free for 7 days, then ₦1,000 a day as a pending seller charge (taken off their payouts), up to
-- day 30. One charge per order per Lagos day, so the job can run any number of times a day.
ALTER TABLE "seller_charges" ADD COLUMN "storage_day" DATE;

CREATE UNIQUE INDEX "seller_charges_order_storage_day_key" ON "seller_charges"("order_id", "storage_day");
