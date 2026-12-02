/**
 * Pure helpers in @gadget-bidding/shared that the app and the admin use: Cloudinary thumbnails
 * for lists and grids, and which failed requests the app sends again.
 */
import {
  GET_RETRY_LIMIT,
  THUMB_WIDTHS,
  cloudinaryThumb,
  retryDelayMs,
  shouldRetryRequest,
  thumbWidth,
} from '@gadget-bidding/shared';

const CLD = 'https://res.cloudinary.com/demo-cloud/image/upload';

describe('cloudinaryThumb', () => {
  it('asks Cloudinary for a small, auto-format copy', () => {
    expect(cloudinaryThumb(`${CLD}/v1712345678/gadget-bidding/gadgets/abc.jpg`, 300)).toBe(
      `${CLD}/f_auto,q_auto,c_limit,w_320/v1712345678/gadget-bidding/gadgets/abc.jpg`
    );
    expect(cloudinaryThumb(`${CLD}/gadget-bidding/gadgets/abc.png`, 96)).toBe(
      `${CLD}/f_auto,q_auto,c_limit,w_96/gadget-bidding/gadgets/abc.png`
    );
  });

  it('keeps a query string', () => {
    expect(cloudinaryThumb(`${CLD}/v1/a.jpg?_a=xyz`, 160)).toBe(`${CLD}/f_auto,q_auto,c_limit,w_160/v1/a.jpg?_a=xyz`);
  });

  it('only changes public res.cloudinary.com images', () => {
    const untouched = [
      'https://api.gadgetsbidding.com/uploads/gadgets/a.jpg',
      '/uploads/gadgets/a.jpg',
      'https://images.unsplash.com/photo-1.jpg',
      'https://res.cloudinary.com/demo-cloud/video/upload/v1/clip.mp4',
      'https://res.cloudinary.com/demo-cloud/image/private/s--abc--/v1/doc.jpg',
      'https://res.cloudinary.com/demo-cloud/image/authenticated/v1/doc.jpg',
      `${CLD}/s--Xy12ab--/v1/signed.jpg`,
      `${CLD}/v1/receipt.pdf`,
      'https://evil.example/res.cloudinary.com/demo/image/upload/v1/a.jpg',
    ];
    for (const url of untouched) expect(cloudinaryThumb(url, 320)).toBe(url);
  });

  it('never stacks a second transformation', () => {
    const once = cloudinaryThumb(`${CLD}/v1/a.jpg`, 320);
    expect(cloudinaryThumb(once, 160)).toBe(once);
    expect(cloudinaryThumb(`${CLD}/c_fill,h_200/v1/a.jpg`, 160)).toBe(`${CLD}/c_fill,h_200/v1/a.jpg`);
  });

  it('is empty for nothing', () => {
    expect(cloudinaryThumb(null, 100)).toBe('');
    expect(cloudinaryThumb(undefined, 100)).toBe('');
    expect(cloudinaryThumb('', 100)).toBe('');
  });
});

describe('thumbWidth', () => {
  it('rounds up to a standard width, so the CDN can reuse copies', () => {
    expect(thumbWidth(1)).toBe(96);
    expect(thumbWidth(96)).toBe(96);
    expect(thumbWidth(97)).toBe(160);
    expect(thumbWidth(450)).toBe(480);
    expect(thumbWidth(5000)).toBe(THUMB_WIDTHS[THUMB_WIDTHS.length - 1]);
    expect(thumbWidth(Number.NaN)).toBe(96);
  });
});

describe('shouldRetryRequest', () => {
  it('retries reads that got no answer (offline, timeout) or a server error', () => {
    expect(shouldRetryRequest({ method: 'get', attempt: 0 })).toBe(true);
    expect(shouldRetryRequest({ method: 'get', code: 'ECONNABORTED', attempt: 0 })).toBe(true);
    expect(shouldRetryRequest({ method: 'GET', status: 502, attempt: 1 })).toBe(true);
    expect(shouldRetryRequest({ method: 'head', status: 503, attempt: 0 })).toBe(true);
  });

  it('never retries writes (a POST could pay or bid twice)', () => {
    for (const method of ['post', 'put', 'patch', 'delete']) {
      expect(shouldRetryRequest({ method, attempt: 0 })).toBe(false);
      expect(shouldRetryRequest({ method, status: 503, attempt: 0 })).toBe(false);
    }
  });

  it('never retries a 4xx, a cancel, or maintenance', () => {
    for (const status of [400, 401, 403, 404, 409, 422, 426, 429]) {
      expect(shouldRetryRequest({ method: 'get', status, attempt: 0 })).toBe(false);
    }
    expect(shouldRetryRequest({ method: 'get', code: 'ERR_CANCELED', attempt: 0 })).toBe(false);
    expect(shouldRetryRequest({ method: 'get', status: 503, serverCode: 'MAINTENANCE', attempt: 0 })).toBe(false);
    expect(shouldRetryRequest({ method: 'get', status: 501, attempt: 0 })).toBe(false);
  });

  it('gives up after the limit', () => {
    expect(shouldRetryRequest({ method: 'get', status: 500, attempt: GET_RETRY_LIMIT - 1 })).toBe(true);
    expect(shouldRetryRequest({ method: 'get', status: 500, attempt: GET_RETRY_LIMIT })).toBe(false);
  });
});

describe('retryDelayMs', () => {
  it('backs off: about 0.5 s, then 1.5 s, with some spread', () => {
    expect(retryDelayMs(0, () => 0.5)).toBe(500);
    expect(retryDelayMs(1, () => 0.5)).toBe(1500);
    expect(retryDelayMs(0, () => 0)).toBe(375);
    expect(retryDelayMs(0, () => 1)).toBe(625);
  });
});
