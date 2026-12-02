/**
 * Response compression: what gets compressed (pure decisions), and the middleware on a fake
 * response (a whole JSON body is gzipped/Brotli'd and still reads back the same; pieces, small
 * bodies, images and webhooks are left alone).
 */
import zlib from 'zlib';
import type { NextFunction, Request, Response } from 'express';
import {
  MIN_COMPRESS_BYTES,
  compressResponses,
  compressionDecision,
  isCompressibleType,
  isSkippedPath,
  pickEncoding,
} from './compression.middleware';

describe('pickEncoding: what the client accepts', () => {
  it('prefers Brotli, then gzip', () => {
    expect(pickEncoding('gzip, deflate, br')).toBe('br');
    expect(pickEncoding('gzip')).toBe('gzip'); // Android's OkHttp
    expect(pickEncoding('deflate')).toBeNull();
  });

  it('honours q-values and refusals', () => {
    expect(pickEncoding('br;q=0.5, gzip;q=0.9')).toBe('gzip');
    expect(pickEncoding('br;q=0, gzip')).toBe('gzip');
    expect(pickEncoding('gzip;q=0, br;q=0')).toBeNull();
    expect(pickEncoding('br;q=0.8, gzip;q=0.8')).toBe('br');
  });

  it('reads * and identity', () => {
    expect(pickEncoding('*')).toBe('br');
    expect(pickEncoding('identity')).toBeNull();
    expect(pickEncoding('*;q=0, gzip')).toBe('gzip');
  });

  it('is nothing without the header', () => {
    expect(pickEncoding(undefined)).toBeNull();
    expect(pickEncoding('')).toBeNull();
  });
});

describe('isCompressibleType', () => {
  it('compresses text-like answers', () => {
    for (const t of ['application/json; charset=utf-8', 'text/html', 'text/plain', 'application/problem+json', 'image/svg+xml']) {
      expect(isCompressibleType(t)).toBe(true);
    }
  });

  it('leaves already-compressed types and event streams alone', () => {
    for (const t of ['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'application/pdf', 'application/zip', 'application/octet-stream', 'text/event-stream']) {
      expect(isCompressibleType(t)).toBe(false);
    }
    expect(isCompressibleType(undefined)).toBe(false);
  });
});

describe('compressionDecision', () => {
  const base = {
    method: 'GET',
    statusCode: 200,
    contentType: 'application/json; charset=utf-8',
    contentEncoding: undefined,
    cacheControl: undefined,
    size: 5000,
    encoding: 'gzip' as const,
  };

  it('compresses a big JSON answer', () => {
    expect(compressionDecision(base)).toEqual({ compress: true, vary: true });
  });

  it('skips small bodies (but still varies, for caches)', () => {
    expect(compressionDecision({ ...base, size: MIN_COMPRESS_BYTES - 1 })).toEqual({ compress: false, vary: true });
    expect(compressionDecision({ ...base, size: MIN_COMPRESS_BYTES }).compress).toBe(true);
  });

  it('skips when the client accepts no encoding', () => {
    expect(compressionDecision({ ...base, encoding: null })).toEqual({ compress: false, vary: true });
  });

  it('never compresses twice, or against no-transform', () => {
    expect(compressionDecision({ ...base, contentEncoding: 'gzip' }).compress).toBe(false);
    expect(compressionDecision({ ...base, contentEncoding: 'identity' }).compress).toBe(true);
    expect(compressionDecision({ ...base, cacheControl: 'private, no-transform' }).compress).toBe(false);
  });

  it('skips bodiless answers and images', () => {
    expect(compressionDecision({ ...base, statusCode: 204 })).toEqual({ compress: false, vary: false });
    expect(compressionDecision({ ...base, statusCode: 304 })).toEqual({ compress: false, vary: false });
    expect(compressionDecision({ ...base, method: 'HEAD' }).compress).toBe(false);
    expect(compressionDecision({ ...base, contentType: 'image/jpeg' })).toEqual({ compress: false, vary: false });
  });
});

describe('isSkippedPath', () => {
  it('never touches webhooks or socket.io', () => {
    expect(isSkippedPath('/api/v1/webhooks/paystack')).toBe(true);
    expect(isSkippedPath('/socket.io/')).toBe(true);
    expect(isSkippedPath('/api/v1/auctions')).toBe(false);
  });
});

/** Just enough of an Express response to run the middleware. */
const fakeRes = () => {
  const headers = new Map<string, unknown>();
  const sent: { chunks: Buffer[]; ended: boolean; headersSent: boolean } = { chunks: [], ended: false, headersSent: false };
  let resolveEnd: () => void;
  const ended = new Promise<void>(r => (resolveEnd = r));
  const res = {
    statusCode: 200,
    get headersSent() {
      return sent.headersSent;
    },
    getHeader: (k: string) => headers.get(k.toLowerCase()),
    setHeader: (k: string, v: unknown) => headers.set(k.toLowerCase(), v),
    write(chunk: Buffer | string) {
      sent.headersSent = true;
      sent.chunks.push(Buffer.from(chunk));
      return true;
    },
    // Same argument shapes as Node: end(cb), end(chunk, cb), end(chunk, encoding, cb).
    end(chunk?: Buffer | string | (() => void), enc?: unknown, cb?: () => void) {
      if (typeof chunk === 'function') {
        cb = chunk;
        chunk = undefined;
      } else if (typeof enc === 'function') {
        cb = enc as () => void;
      }
      sent.headersSent = true;
      if (chunk != null) sent.chunks.push(Buffer.from(chunk as Buffer));
      sent.ended = true;
      cb?.();
      resolveEnd();
      return this;
    },
  };
  return { res: res as unknown as Response & typeof res, headers, sent, ended };
};

const run = (path: string, acceptEncoding: string | undefined, method = 'GET') => {
  const req = { method, path, headers: acceptEncoding ? { 'accept-encoding': acceptEncoding } : {} } as unknown as Request;
  const f = fakeRes();
  const originalEnd = f.res.end;
  const next = jest.fn() as NextFunction;
  compressResponses(req, f.res, next);
  return { ...f, next, originalEnd };
};

const bigJson = JSON.stringify({ items: Array.from({ length: 200 }, (_, i) => ({ id: i, title: `iPhone 13 Pro ${i}` })) });

describe('compressResponses (middleware)', () => {
  it('gzips a whole JSON answer, and it reads back the same', async () => {
    const { res, headers, sent, ended, next } = run('/api/v1/auctions', 'gzip');
    expect(next).toHaveBeenCalled();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Length', Buffer.byteLength(bigJson));
    res.end(bigJson, 'utf8');
    await ended;
    const body = Buffer.concat(sent.chunks);
    expect(headers.get('content-encoding')).toBe('gzip');
    expect(headers.get('content-length')).toBe(body.length);
    expect(headers.get('vary')).toBe('Accept-Encoding');
    expect(body.length).toBeLessThan(Buffer.byteLength(bigJson));
    expect(zlib.gunzipSync(body).toString()).toBe(bigJson);
  });

  it('uses Brotli when the client takes it', async () => {
    const { res, headers, sent, ended } = run('/api/v1/auctions', 'gzip, deflate, br');
    res.setHeader('Content-Type', 'application/json');
    res.end(Buffer.from(bigJson));
    await ended;
    expect(headers.get('content-encoding')).toBe('br');
    expect(zlib.brotliDecompressSync(Buffer.concat(sent.chunks)).toString()).toBe(bigJson);
  });

  it('sends a small answer as it is', async () => {
    const { res, headers, sent, ended } = run('/api/v1/health', 'gzip');
    res.setHeader('Content-Type', 'application/json');
    res.end('{"status":"ok"}');
    await ended;
    expect(headers.get('content-encoding')).toBeUndefined();
    expect(Buffer.concat(sent.chunks).toString()).toBe('{"status":"ok"}');
  });

  it('leaves anything written in pieces alone (files, streams, server-sent events)', async () => {
    const { res, headers, sent, ended } = run('/uploads/a.json', 'gzip');
    res.setHeader('Content-Type', 'application/json');
    res.write(bigJson.slice(0, 2000));
    res.end(bigJson.slice(2000));
    await ended;
    expect(headers.get('content-encoding')).toBeUndefined();
    expect(Buffer.concat(sent.chunks).toString()).toBe(bigJson);
  });

  it('leaves images, HEAD and webhooks alone', async () => {
    const img = run('/uploads/photo.jpg', 'gzip');
    img.res.setHeader('Content-Type', 'image/jpeg');
    img.res.end(Buffer.alloc(5000, 1));
    await img.ended;
    expect(img.headers.get('content-encoding')).toBeUndefined();

    const head = run('/api/v1/auctions', 'gzip', 'HEAD');
    expect(head.res.end).toBe(head.originalEnd); // not wrapped at all
    expect(head.next).toHaveBeenCalled();

    const hook = run('/api/v1/webhooks/paystack', 'gzip', 'POST');
    expect(hook.res.end).toBe(hook.originalEnd);
    hook.res.setHeader('Content-Type', 'application/json');
    hook.res.end(bigJson);
    await hook.ended;
    expect(hook.headers.get('content-encoding')).toBeUndefined();
  });

  it('runs the end callback once the compressed body is out', async () => {
    const { res, ended } = run('/api/v1/auctions', 'gzip');
    res.setHeader('Content-Type', 'application/json');
    const done = jest.fn();
    res.end(bigJson, done);
    await ended;
    expect(done).toHaveBeenCalledTimes(1);
  });
});
