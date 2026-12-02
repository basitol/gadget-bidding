import type { NextFunction, Request, Response } from 'express';
import { bearerUserId } from '../../utils/requestUser';
import { DEVICE_ID_HEADER, deviceHashFromHeader, recordDevice } from '../../services/risk/accountLinks';

/** The hashed X-Device-Id of this request (the app sends it on every call; older builds don't). */
export const requestDeviceHash = (req: Request): string | undefined => deviceHashFromHeader(req.headers[DEVICE_ID_HEADER]);

/**
 * Remember which phone each signed-in account uses (services/risk/accountLinks.ts). Runs on
 * every request, writes at most once an hour per account and phone, never waits for the write.
 */
export const rememberDevice = (req: Request, _res: Response, next: NextFunction) => {
  const hash = requestDeviceHash(req);
  const userId = hash ? bearerUserId(req) : null;
  if (hash && userId) void recordDevice(userId, hash);
  next();
};
