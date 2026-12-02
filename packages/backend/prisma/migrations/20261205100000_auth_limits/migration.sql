-- Per-account limits on sign-in checks (services/auth/accountLimits.ts), counted in one statement
-- each so parallel requests can't slip past them:
--   reauth_pw:<user>          wrong passwords at "Confirm it's you" (5 in 15 min locks it 15 min)
--   guess:<purpose>:<account> 6-digit / app / backup code guesses per hour, across every new code
--   send:<purpose>:<account>  codes sent per hour
-- One row per key: hits in the current window and when the window (or lock) ends. Rows past their
-- end are reset on the next hit and cleared now and then by the service itself.
CREATE TABLE "auth_limits" (
  "key" VARCHAR(300) NOT NULL,
  "hits" INTEGER NOT NULL DEFAULT 0,
  "window_ends_at" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "auth_limits_pkey" PRIMARY KEY ("key")
);

CREATE INDEX "idx_auth_limits_window_ends_at" ON "auth_limits"("window_ends_at");
