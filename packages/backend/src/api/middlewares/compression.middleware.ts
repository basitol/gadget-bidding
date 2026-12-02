import zlib from 'zlib';
import type { NextFunction, Request, Response } from 'express';
import config from '../../config';

/**
 * gzip / Brotli for API answers, with Node's own zlib (no package). Only whole bodies sent in one
 * go (res.json / res.send) are compressed: anything written in pieces — files, streams, server-sent
 * events — goes out untouched, as do small bodies, types that are already compressed (images,
 * video, PDFs, archives) and anything that already has a Content-Encoding. Webhooks (mounted with
 * express.raw before this) and socket.io (its own handler on /socket.io) never pass through here.
 */

export type Encoding = 'br' | 'gzip';

/** Under this many bytes the headers and the work cost more than they save. */
export const MIN_COMPRESS_BYTES = 1024;

/**
 * What the client accepts, best first: Brotli when it's at least as welcome as gzip, else gzip,
 * else nothing. Honours q-values ("gzip;q=0" means no), "*" and "identity".
 */
export const pickEncoding = (acceptEncoding: string | string[] | undefined): Encoding | null => {
  const header = Array.isArray(acceptEncoding) ? acceptEncoding.join(',') : acceptEncoding;
  if (!header) return null;
  const q = new Map<string, number>();
  for (const part of header.split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    if (!name) continue;
    let weight = 1;
    for (const p of params) {
      const [k, v] = p.trim().split('=');
      if (k === 'q') {
        const n = Number(v);
        weight = Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
      }
    }
    q.set(name, weight);
  }
  const star = q.get('*');
  const weightOf = (e: Encoding) => q.get(e) ?? (star !== undefined ? star : 0);
  const br = weightOf('br');
  const gzip = weightOf('gzip');
  if (br > 0 && br >= gzip) return 'br';
  if (gzip > 0) return 'gzip';
  return null;
};

/** Text-like types that shrink. Images, video, audio, PDFs, archives and event streams don't. */
export const isCompressibleType = (contentType: unknown): boolean => {
  if (typeof contentType !== 'string' || !contentType) return false;
  const type = contentType.split(';')[0].trim().toLowerCase();
  if (type === 'text/event-stream') return false;
  if (type.startsWith('text/')) return true;
  return (
    type === 'application/json' ||
    type === 'application/javascript' ||
    type === 'application/xml' ||
    type === 'image/svg+xml' ||
    type.endsWith('+json') ||
    type.endsWith('+xml')
  );
};

/** Whether one finished answer should be compressed (and whether caches need Vary). */
export const compressionDecision = (r: {
  method: string;
  statusCode: number;
  contentType: unknown;
  contentEncoding: unknown;
  cacheControl: unknown;
  size: number;
  encoding: Encoding | null;
}): { compress: boolean; vary: boolean } => {
  const bodyless = r.method === 'HEAD' || r.statusCode === 204 || r.statusCode === 304 || r.statusCode < 200;
  const typeOk = isCompressibleType(r.contentType);
  const vary = !bodyless && typeOk;
  const already = typeof r.contentEncoding === 'string' && r.contentEncoding.trim() !== '' && r.contentEncoding !== 'identity';
  const noTransform = typeof r.cacheControl === 'string' && /no-transform/i.test(r.cacheControl);
  const compress = vary && !!r.encoding && !already && !noTransform && r.size >= MIN_COMPRESS_BYTES;
  return { compress, vary };
};

/** Paths that must never be touched: webhooks (raw bodies, signatures) and socket.io. */
export const isSkippedPath = (path: string) =>
  path.startsWith(`/api/${config.apiVersion}/webhooks`) || path.startsWith('/socket.io');

const compress = (body: Buffer, encoding: Encoding, done: (err: Error | null, out: Buffer) => void) => {
  if (encoding === 'br') {
    // Quality 4: most of Brotli's gain at a fraction of the default (11) CPU cost, for live answers.
    zlib.brotliCompress(
      body,
      {
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
          [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length,
          [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
        },
      },
      done
    );
  } else {
    zlib.gzip(body, { level: 6 }, done);
  }
};

const addVary = (res: Response, field: string) => {
  const current = res.getHeader('Vary');
  const list = (Array.isArray(current) ? current.join(',') : String(current ?? ''))
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  if (list.includes('*') || list.some(v => v.toLowerCase() === field.toLowerCase())) return;
  res.setHeader('Vary', [...list, field].join(', '));
};

type EndCallback = () => void;

export const compressResponses = (req: Request, res: Response, next: NextFunction) => {
  if (req.method === 'HEAD' || isSkippedPath(req.path)) return next();
  const encoding = pickEncoding(req.headers['accept-encoding']);

  const originalWrite = res.write;
  const originalEnd = res.end;
  const restore = () => {
    res.write = originalWrite;
    res.end = originalEnd;
  };

  // Written in pieces (a file, a stream, server-sent events): leave it all alone.
  res.write = function (this: Response, ...args: unknown[]) {
    restore();
    return (originalWrite as (...a: unknown[]) => boolean).apply(this, args);
  } as Response['write'];

  res.end = function (this: Response, chunk?: unknown, encodingArg?: unknown, cb?: unknown) {
    restore();
    if (typeof chunk === 'function') {
      cb = chunk;
      chunk = undefined;
      encodingArg = undefined;
    } else if (typeof encodingArg === 'function') {
      cb = encodingArg;
      encodingArg = undefined;
    }
    const callback = typeof cb === 'function' ? (cb as EndCallback) : undefined;
    const passThrough = () =>
      (originalEnd as (...a: unknown[]) => Response).call(
        this,
        ...(chunk === undefined ? [] : [chunk, ...(encodingArg ? [encodingArg] : [])]),
        ...(callback ? [callback] : [])
      );

    if (chunk == null || res.headersSent || !(typeof chunk === 'string' || Buffer.isBuffer(chunk))) {
      return passThrough();
    }
    const body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, (encodingArg as BufferEncoding) || 'utf8');
    const decision = compressionDecision({
      method: req.method,
      statusCode: res.statusCode,
      contentType: res.getHeader('Content-Type'),
      contentEncoding: res.getHeader('Content-Encoding'),
      cacheControl: res.getHeader('Cache-Control'),
      size: body.length,
      encoding,
    });
    if (decision.vary) addVary(res, 'Accept-Encoding');
    if (!decision.compress || !encoding) return passThrough();

    compress(body, encoding, (err, out) => {
      if (err || out.length >= body.length) {
        (originalEnd as (...a: unknown[]) => Response).call(res, body, ...(callback ? [callback] : []));
        return;
      }
      res.setHeader('Content-Encoding', encoding);
      res.setHeader('Content-Length', out.length);
      (originalEnd as (...a: unknown[]) => Response).call(res, out, ...(callback ? [callback] : []));
    });
    return res;
  } as Response['end'];

  next();
};
