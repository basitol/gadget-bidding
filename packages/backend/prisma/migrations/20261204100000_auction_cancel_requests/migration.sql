-- Admin cancels of auctions (owner's rule, 2026-12-02). Every admin cancel is recorded here with its
-- reason. One that needs a second admin (the auction has bids, or the seller strike would pause a
-- seller with live auctions or money in escrow) waits as 'pending' until another admin approves
-- (the auction is then cancelled), declines it, or the requester withdraws it.
CREATE TABLE "auction_cancel_requests" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "auction_id" UUID NOT NULL,
    "requested_by" UUID,
    "decided_by" UUID,
    "reason" VARCHAR(30) NOT NULL,
    "note" VARCHAR(500),
    "seller_fault" BOOLEAN NOT NULL DEFAULT false,
    "status" VARCHAR(20) NOT NULL DEFAULT 'pending',
    "bids_at_request" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT NOW(),
    "decided_at" TIMESTAMP(6),
    CONSTRAINT "auction_cancel_requests_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "auction_cancel_requests_reason_check"
        CHECK ("reason" IN ('fake_listing', 'wrong_listing', 'seller_cant_sell', 'other')),
    CONSTRAINT "auction_cancel_requests_status_check"
        CHECK ("status" IN ('pending', 'approved', 'declined', 'withdrawn'))
);

CREATE INDEX "idx_auction_cancel_requests_auction" ON "auction_cancel_requests" ("auction_id", "created_at" DESC);
-- At most one waiting request per auction.
CREATE UNIQUE INDEX "auction_cancel_requests_one_pending" ON "auction_cancel_requests" ("auction_id")
    WHERE "status" = 'pending';

ALTER TABLE "auction_cancel_requests" ADD CONSTRAINT "auction_cancel_requests_auction_id_fkey"
    FOREIGN KEY ("auction_id") REFERENCES "auctions"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "auction_cancel_requests" ADD CONSTRAINT "auction_cancel_requests_requested_by_fkey"
    FOREIGN KEY ("requested_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
ALTER TABLE "auction_cancel_requests" ADD CONSTRAINT "auction_cancel_requests_decided_by_fkey"
    FOREIGN KEY ("decided_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
