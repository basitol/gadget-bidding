-- Failed-attempt limit on every 6-digit code (ROADMAP #21). Each guess at a code is counted here
-- before it is compared, in one statement:
--   UPDATE user_verifications SET attempts = attempts + 1 WHERE id = $1 AND attempts < 5 RETURNING ...
-- so parallel guesses can't get more than 5 comparisons. At 5 the code is dead (even if the next
-- guess is right); sending a new code resets the count. Rows that existed before this start at 0.
ALTER TABLE "user_verifications" ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0;
