-- Listing review: "Request changes" with reasons, "Reject listing" for good, and a record of every
-- decision (admin Listing review: approved today, average review time, a seller's history).
--
-- gadgets.status stays as it is ('rejected' = sent back to the seller, which the seller app already
-- shows under "Changes requested"). Two columns say more:
--   change_reasons  the reasons our team picked (codes from shared/src/listingReview.ts); the text
--                   the seller reads stays in rejection_reason.
--   rejection_final true when the listing was turned down for good: the seller can't send it again.
ALTER TABLE "gadgets" ADD COLUMN "change_reasons" TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE "gadgets" ADD COLUMN "rejection_final" BOOLEAN NOT NULL DEFAULT false;

-- One row per review decision. queued_at is when the listing entered the queue (its updated_at at the
-- time), so decided_at - queued_at is how long it waited. Both are stamped like gadgets.updated_at
-- (session NOW()), so compare them with each other or with NOW() in SQL.
CREATE TABLE "listing_reviews" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "gadget_id" UUID NOT NULL,
    "reviewer_id" UUID,
    "decision" VARCHAR(20) NOT NULL,
    "reasons" TEXT[] NOT NULL DEFAULT '{}',
    "note" TEXT,
    "checklist" TEXT[] NOT NULL DEFAULT '{}',
    "queued_at" TIMESTAMP(6),
    "decided_at" TIMESTAMP(6) NOT NULL DEFAULT NOW(),
    CONSTRAINT "listing_reviews_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "listing_reviews_decision_check" CHECK ("decision" IN ('approved', 'changes_requested', 'rejected'))
);

CREATE INDEX "idx_listing_reviews_decided" ON "listing_reviews" ("decided_at" DESC);
CREATE INDEX "idx_listing_reviews_gadget" ON "listing_reviews" ("gadget_id", "decided_at" DESC);

ALTER TABLE "listing_reviews" ADD CONSTRAINT "listing_reviews_gadget_id_fkey"
    FOREIGN KEY ("gadget_id") REFERENCES "gadgets"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "listing_reviews" ADD CONSTRAINT "listing_reviews_reviewer_id_fkey"
    FOREIGN KEY ("reviewer_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION;

-- Earlier decisions from the audit log (no queue time was kept for them). "Reject" used to mean
-- "send back to the seller", so those count as changes requested.
INSERT INTO "listing_reviews" ("gadget_id", "reviewer_id", "decision", "note", "decided_at")
SELECT al."resource_id",
       al."user_id",
       CASE al."action" WHEN 'gadget_approve' THEN 'approved' ELSE 'changes_requested' END,
       CASE WHEN al."action" = 'gadget_reject' THEN LEFT(al."changes"->>'reason', 1000) END,
       COALESCE(al."created_at", NOW())
FROM "audit_logs" al
JOIN "gadgets" g ON g."id" = al."resource_id"
WHERE al."action" IN ('gadget_approve', 'gadget_reject')
  AND al."resource_type" = 'gadget';
