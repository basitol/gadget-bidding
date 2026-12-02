-- Admin auction actions beyond Cancel (owner's pick, 2026-12-02): Pause, Resume, Add 1 hour and
-- End now share auction_cancel_requests (reason, audit, one waiting request per auction, a second
-- admin when the auction has bids). action says which; meta keeps what Resume needs (the time a
-- paused auction had left).
ALTER TABLE "auction_cancel_requests" ADD COLUMN "action" VARCHAR(20) NOT NULL DEFAULT 'cancel';
ALTER TABLE "auction_cancel_requests" ADD COLUMN "meta" JSONB;
ALTER TABLE "auction_cancel_requests" ADD CONSTRAINT "auction_cancel_requests_action_check"
    CHECK ("action" IN ('cancel', 'pause', 'resume', 'add_hour', 'end_now'));
ALTER TABLE "auction_cancel_requests" DROP CONSTRAINT "auction_cancel_requests_reason_check";
ALTER TABLE "auction_cancel_requests" ADD CONSTRAINT "auction_cancel_requests_reason_check"
    CHECK ("reason" IN ('fake_listing', 'wrong_listing', 'seller_cant_sell',
                        'checking_listing', 'technical_problem', 'seller_request', 'other'));
