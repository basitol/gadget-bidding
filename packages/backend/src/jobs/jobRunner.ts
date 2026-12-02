import logger from '../utils/logger';
import { JOB_RUNNER_KEY, JobLeader, lockSession } from '../services/locks/advisoryLocks';

/**
 * One job runner across every backend instance (ROADMAP #14). Every instance keeps its 30 s
 * timer, but each tick first asks `check()`: only the instance holding the job lock (a Postgres
 * session advisory lock, services/locks/advisoryLocks.ts) runs it. The others stand by and try
 * to take the lock on each tick, so when the runner dies (its session ends and Postgres frees
 * the lock) another instance takes over within a tick. Works with or without Redis.
 */
export const jobRunner = new JobLeader(lockSession, JOB_RUNNER_KEY, logger);

/** For /api/v1/health: does this instance run the background job right now? */
export const runsBackgroundJob = (): boolean => jobRunner.isLeader();
