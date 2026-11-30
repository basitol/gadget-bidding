import { Request, Response, NextFunction } from 'express';
import logger from '../../utils/logger';
import {
  claimKey,
  completeKey,
  IdempotencyScope,
  requestHash,
} from '../../services/idempotency/idempotency.service';

/** The header the app sends on money POSTs (one value per action, the same on a retry). */
export const IDEMPOTENCY_HEADER = 'Idempotency-Key';
/** Set on a stored answer sent back for a retry. */
export const IDEMPOTENT_REPLAY_HEADER = 'Idempotent-Replayed';

/** UUIDs from the app; anything 8–255 characters of letters, digits and - _ : . is accepted. */
const KEY_RE = /^[A-Za-z0-9_\-:.]{8,255}$/;

const refuse = (res: Response, status: number, code: string, error: string) =>
  res.status(status).json({ success: false, code, error });

/**
 * Honour an Idempotency-Key on a money POST. Goes after `authenticate` and the validators (the key
 * is scoped to the signed-in user; refused requests don't use it up).
 *
 * - No header: runs as before. Optional on purpose: app builds from before this change don't send
 *   one and must keep working (DECISIONS › Money).
 * - New key: claimed, the handler runs, its answer (any status) is stored before it's sent.
 * - Key already answered with the same request: that answer again, byte for byte, nothing runs.
 * - Same key, different request: 422 IDEMPOTENCY_KEY_REUSED.
 * - Same key while the first request is still running: 409 IDEMPOTENCY_IN_PROGRESS.
 */
export const idempotent =
  (scope: IdempotencyScope) =>
  async (req: Request, res: Response, next: NextFunction) => {
    const raw = req.get(IDEMPOTENCY_HEADER);
    if (raw === undefined || !req.user) return next();

    const key = raw.trim();
    if (!KEY_RE.test(key)) {
      return refuse(res, 400, 'IDEMPOTENCY_KEY_INVALID', 'Something went wrong sending that. Update the app and try again.');
    }

    const userId = req.user.user_id;
    let claim;
    try {
      claim = await claimKey({
        userId,
        key,
        scope,
        requestHash: requestHash(req.method, req.originalUrl.split('?')[0], req.body),
      });
    } catch (error) {
      // No claim, no money move: never run the action unguarded.
      logger.error(`Idempotency claim failed (${scope}):`, error);
      return refuse(res, 503, 'IDEMPOTENCY_UNAVAILABLE', 'That didn’t go through. Try again.');
    }

    switch (claim.kind) {
      case 'replay':
        res.set(IDEMPOTENT_REPLAY_HEADER, 'true');
        return res.status(claim.status).type('application/json').send(claim.body);
      case 'mismatch':
        return refuse(res, 422, 'IDEMPOTENCY_KEY_REUSED', 'That doesn’t match what you sent before. Start again.');
      case 'in_progress':
        res.set('Retry-After', '2');
        return refuse(res, 409, 'IDEMPOTENCY_IN_PROGRESS', 'Your last try is still going through. Check again in a moment.');
    }

    // Claimed: keep the first answer before sending it, so a retry that lands right after gets it.
    const claimId = claim.id;
    const sendJson = res.json.bind(res);
    let answered = false;
    res.json = ((body?: unknown) => {
      if (answered) return sendJson(body);
      answered = true;
      completeKey(claimId, res.statusCode, JSON.stringify(body) ?? 'null')
        .catch(error => logger.error(`Idempotency key ${claimId} not stored (${scope}); retries get 409:`, error))
        .finally(() => sendJson(body));
      return res;
    }) as Response['json'];
    res.on('close', () => {
      if (!answered) logger.warn(`Idempotency key ${claimId} (${scope}) closed without a JSON answer; retries get 409`);
    });

    next();
  };
