/**
 * Normalize stored upload URLs to a stable path (/uploads/...).
 * External URLs (e.g. Unsplash) are returned unchanged.
 */
export function normalizeMediaPath(url: string): string {
  if (!url) return url;

  if (url.startsWith('/uploads/')) {
    return url;
  }

  if (/^https?:\/\//i.test(url)) {
    try {
      const { pathname } = new URL(url);
      if (pathname.startsWith('/uploads/')) {
        return pathname;
      }
    } catch {
      // fall through
    }
    return url;
  }

  return url;
}

/**
 * Resolve a media URL for the current client.
 * - Local uploads: prepend apiOrigin when provided; otherwise keep relative (admin/vite proxy).
 * - External URLs: unchanged.
 */
export function resolveMediaUrl(
  url: string | undefined | null,
  apiOrigin?: string
): string {
  if (!url) return '';

  if (/^https?:\/\//i.test(url)) {
    const path = normalizeMediaPath(url);
    if (path === url) {
      return url;
    }
    url = path;
  }

  if (url.startsWith('/uploads/')) {
    if (!apiOrigin) {
      return url;
    }
    const base = apiOrigin
      .replace(/\/api\/v1\/?$/i, '')
      .replace(/\/$/, '');
    return `${base}${url}`;
  }

  if (url.startsWith('/') && apiOrigin) {
    const base = apiOrigin
      .replace(/\/api\/v1\/?$/i, '')
      .replace(/\/$/, '');
    return `${base}${url}`;
  }

  return url;
}

/**
 * Widths we ask Cloudinary for. Few distinct sizes means more cache hits and fewer new
 * transformations (each new one counts against the free plan's monthly credits).
 */
export const THUMB_WIDTHS = [96, 160, 240, 320, 480, 640, 800] as const;

/** The smallest standard width that covers `px` (the largest for anything bigger). */
export function thumbWidth(px: number): number {
  const want = Number.isFinite(px) && px > 0 ? Math.ceil(px) : THUMB_WIDTHS[0];
  return THUMB_WIDTHS.find(w => w >= want) ?? THUMB_WIDTHS[THUMB_WIDTHS.length - 1];
}

const CLOUDINARY_IMAGE = /^(https?:\/\/res\.cloudinary\.com\/[^/?#]+\/image\/upload\/)([^?#]*)(.*)$/i;
/** A path segment that is already a transformation ("w_400", "f_auto,q_auto", "c_fill,h_200"). */
const TRANSFORMATION = /^[a-z]{1,3}_[^/]*$/i;

/**
 * A smaller copy of a Cloudinary image for lists and grids: `f_auto,q_auto,c_limit,w_<width>`
 * (best format and quality for the device, never wider than the original). Only public
 * res.cloudinary.com image URLs change; anything else comes back as it was: our own /uploads
 * files, other hosts, signed or private links (a changed URL would break the signature), videos,
 * PDFs and URLs that already carry a transformation. Detail screens keep the full-size URL.
 * Plain string matching (React Native's URL class can't read hostnames).
 */
export function cloudinaryThumb(url: string | undefined | null, width: number): string {
  if (!url) return '';
  const m = CLOUDINARY_IMAGE.exec(url);
  if (!m) return url;
  const [, head, path, tail] = m;
  const first = path.split('/')[0] ?? '';
  if (!path || /^s--[^/]*--$/.test(first) || TRANSFORMATION.test(first) || /\.pdf$/i.test(path)) return url;
  return `${head}f_auto,q_auto,c_limit,w_${thumbWidth(width)}/${path}${tail}`;
}

export function normalizeMediaPaths(urls: string[] | undefined | null): string[] {
  if (!urls?.length) return [];
  return urls.map(normalizeMediaPath);
}

export function resolveMediaPaths(
  urls: string[] | undefined | null,
  apiOrigin?: string
): string[] {
  if (!urls?.length) return [];
  return urls.map(u => resolveMediaUrl(u, apiOrigin)).filter(Boolean);
}
