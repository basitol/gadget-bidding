-- Settings › Team, Invite, Roles & permissions, My account (design › Settings board).

-- One role per team member. permissions = { "<area>": "view" | "manage" } (missing = no access).
-- Super admin (is_super) has every area on manage and can't be edited; built-in roles can't be deleted.
CREATE TABLE "admin_roles" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "key" VARCHAR(40) NOT NULL,
  "name" VARCHAR(40) NOT NULL,
  "description" VARCHAR(160) NOT NULL,
  "tint" VARCHAR(10) NOT NULL DEFAULT 'blue',
  "permissions" JSONB NOT NULL DEFAULT '{}',
  "is_super" BOOLEAN NOT NULL DEFAULT false,
  "is_system" BOOLEAN NOT NULL DEFAULT false,
  "created_by" UUID,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "admin_roles_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "admin_roles_tint_check" CHECK ("tint" IN ('blue', 'violet', 'amber', 'red', 'teal', 'green'))
);
CREATE UNIQUE INDEX "admin_roles_key_key" ON "admin_roles"("key");
CREATE UNIQUE INDEX "admin_roles_name_lower_key" ON "admin_roles"(lower("name"));
ALTER TABLE "admin_roles" ADD CONSTRAINT "admin_roles_created_by_fkey"
  FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

INSERT INTO "admin_roles" ("key", "name", "description", "tint", "permissions", "is_super", "is_system") VALUES
  ('super_admin', 'Super admin', 'Full access to everything, including team, fees and roles', 'blue', '{}', true, true),
  ('verification', 'Verification', 'Reviews new sellers and listings before anything goes live', 'violet',
    '{"seller_kyb":"manage","listings":"manage","inspections":"view","auctions":"view","users":"view","audit":"view"}', false, true),
  ('hub_staff', 'Hub staff', 'Works at the Computer Village hub and inspects sold gadgets', 'amber',
    '{"inspections":"manage","listings":"view","disputes":"view","users":"view"}', false, true),
  ('finance', 'Finance', 'Handles escrow, seller payouts and refunds', 'green',
    '{"payouts":"manage","refunds":"manage","disputes":"view","users":"view","audit":"view"}', false, true),
  ('support', 'Support', 'Helps buyers and sellers and settles disputes', 'teal',
    '{"disputes":"manage","users":"manage","refunds":"view","payouts":"view","seller_kyb":"view","listings":"view"}', false, true);

ALTER TABLE "users" ADD COLUMN "admin_role_id" UUID;
ALTER TABLE "users" ADD COLUMN "invited_by_id" UUID;
-- When 2-step sign-in was last turned on ("Added Jan 14, 2026").
ALTER TABLE "users" ADD COLUMN "two_factor_enabled_at" TIMESTAMP(6);
-- Taken off the team: can't sign in, hidden from Team. Re-inviting the same email brings them back.
ALTER TABLE "users" ADD COLUMN "team_removed_at" TIMESTAMP(6);
ALTER TABLE "users" ADD CONSTRAINT "users_admin_role_id_fkey"
  FOREIGN KEY ("admin_role_id") REFERENCES "admin_roles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "users" ADD CONSTRAINT "users_invited_by_id_fkey"
  FOREIGN KEY ("invited_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "idx_users_admin_role" ON "users"("admin_role_id");

-- Everyone already on the team keeps full access.
UPDATE "users" SET "admin_role_id" = (SELECT "id" FROM "admin_roles" WHERE "key" = 'super_admin')
WHERE "role" = 'admin' AND "admin_role_id" IS NULL;

-- Invites: the link carries a random token; only its sha256 is stored. Works for 72 hours, once.
CREATE TABLE "admin_invites" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "email" VARCHAR(255) NOT NULL,
  "full_name" VARCHAR(255) NOT NULL,
  "role_id" UUID NOT NULL,
  "token_hash" VARCHAR(64) NOT NULL,
  "invited_by" UUID,
  "expires_at" TIMESTAMP(6) NOT NULL,
  "sent_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "accepted_at" TIMESTAMP(6),
  "accepted_user_id" UUID,
  "revoked_at" TIMESTAMP(6),
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "admin_invites_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "admin_invites_token_hash_key" ON "admin_invites"("token_hash");
-- One open invite per email.
CREATE UNIQUE INDEX "admin_invites_one_open" ON "admin_invites"(lower("email"))
  WHERE "accepted_at" IS NULL AND "revoked_at" IS NULL;
ALTER TABLE "admin_invites" ADD CONSTRAINT "admin_invites_role_id_fkey"
  FOREIGN KEY ("role_id") REFERENCES "admin_roles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "admin_invites" ADD CONSTRAINT "admin_invites_invited_by_fkey"
  FOREIGN KEY ("invited_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "admin_invites" ADD CONSTRAINT "admin_invites_accepted_user_id_fkey"
  FOREIGN KEY ("accepted_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 2-step backup codes: sha256 of each code; a code works once.
CREATE TABLE "two_factor_backup_codes" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "code_hash" VARCHAR(64) NOT NULL,
  "used_at" TIMESTAMP(6),
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "two_factor_backup_codes_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "idx_two_factor_backup_codes_user" ON "two_factor_backup_codes"("user_id");
ALTER TABLE "two_factor_backup_codes" ADD CONSTRAINT "two_factor_backup_codes_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- "Where you're signed in": when each session was last used.
ALTER TABLE "refresh_tokens" ADD COLUMN "last_used_at" TIMESTAMP(6);
