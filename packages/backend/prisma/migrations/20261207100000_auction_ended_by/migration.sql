-- Who ended a listing early: the store owner or one of the store's staff ("Ended by Ngozi").
-- Null on listings ended before this (and on ones that ended on their own).
ALTER TABLE "auctions" ADD COLUMN "ended_by" UUID;

ALTER TABLE "auctions" ADD CONSTRAINT "auctions_ended_by_fkey"
  FOREIGN KEY ("ended_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
