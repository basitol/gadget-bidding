import { cloudinaryThumb, resolveMediaUrl, resolveMediaPaths } from '@gadget-bidding/shared';

/**
 * Lists and small tiles: a Cloudinary copy about twice the shown size (sharp on retina screens),
 * in the best format for the browser. Detail views and "open full size" links use mediaUrl.
 * Anything not on Cloudinary comes back as mediaUrl gives it.
 */
export function thumbUrl(url: string | undefined | null, cssPx: number): string {
  return cloudinaryThumb(resolveMediaUrl(url), cssPx * 2);
}

/** Admin uses Vite proxy for /uploads — relative paths work. */
export function mediaUrl(url: string | undefined | null): string {
  return resolveMediaUrl(url);
}

export function mediaUrls(urls: string[] | undefined | null): string[] {
  return resolveMediaPaths(urls);
}
