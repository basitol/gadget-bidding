-- Hub desk (admin › Inspection hub): shelves, riders and their jobs, and who handed items over at the counter.
-- Case desk (admin › Disputes): who on the team handles a case, and team messages sent to one side only.
-- Additive only: new nullable columns and new tables.

-- Where an item sits at the hub ("A-03").
ALTER TABLE "orders" ADD COLUMN "hub_shelf" VARCHAR(12);

-- The team member handling a case (admin only).
ALTER TABLE "disputes" ADD COLUMN "owner_id" UUID;

-- A team message sent to the buyer only or the seller only (null: both see it, as before).
ALTER TABLE "dispute_messages" ADD COLUMN "audience" VARCHAR(10);
ALTER TABLE "dispute_messages" ADD CONSTRAINT "dispute_messages_audience_check"
  CHECK ("audience" IS NULL OR ("audience" IN ('buyer', 'seller') AND "author_role" = 'team'));

-- Our riders.
CREATE TABLE "riders" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "full_name" VARCHAR(120) NOT NULL,
    "phone" VARCHAR(15) NOT NULL,
    "bike_plate" VARCHAR(20),
    "off_on" DATE,
    "removed_at" TIMESTAMP(6),
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "riders_pkey" PRIMARY KEY ("id")
);

-- One job per order and kind: pickup (shop → hub), delivery (hub → buyer), return (hub → seller's shop).
CREATE TABLE "rider_jobs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "order_id" UUID NOT NULL,
    "kind" VARCHAR(10) NOT NULL,
    "rider_id" UUID,
    "window_start" TIMESTAMP(6),
    "window_end" TIMESTAMP(6),
    "assigned_at" TIMESTAMP(6),
    "out_at" TIMESTAMP(6),
    "done_at" TIMESTAMP(6),
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "rider_jobs_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "rider_jobs_kind_check" CHECK ("kind" IN ('pickup', 'delivery', 'return')),
    CONSTRAINT "rider_jobs_window_check" CHECK ("window_start" IS NULL OR "window_end" IS NULL OR "window_end" > "window_start")
);
CREATE UNIQUE INDEX "rider_jobs_order_kind_key" ON "rider_jobs"("order_id", "kind");
CREATE INDEX "idx_rider_jobs_rider" ON "rider_jobs"("rider_id");
ALTER TABLE "rider_jobs" ADD CONSTRAINT "rider_jobs_order_id_fkey"
  FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "rider_jobs" ADD CONSTRAINT "rider_jobs_rider_id_fkey"
  FOREIGN KEY ("rider_id") REFERENCES "riders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Who handed an item over at the counter (or took it away) and that their ID was checked.
CREATE TABLE "hub_handovers" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "order_id" UUID NOT NULL,
    "kind" VARCHAR(12) NOT NULL,
    "person_role" VARCHAR(10) NOT NULL,
    "person_name" VARCHAR(255) NOT NULL,
    "person_ref" UUID,
    "id_checked" BOOLEAN NOT NULL DEFAULT false,
    "recorded_by" UUID,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "hub_handovers_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "hub_handovers_kind_check" CHECK ("kind" IN ('dropoff', 'collection')),
    CONSTRAINT "hub_handovers_person_role_check" CHECK ("person_role" IN ('owner', 'staff', 'buyer', 'rider'))
);
CREATE INDEX "idx_hub_handovers_order" ON "hub_handovers"("order_id");
ALTER TABLE "hub_handovers" ADD CONSTRAINT "hub_handovers_order_id_fkey"
  FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;
