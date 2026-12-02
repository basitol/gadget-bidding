import { Image, PixelRatio } from 'react-native';
import * as ImageManipulator from 'expo-image-manipulator';
import { cloudinaryThumb, resolveMediaUrl, resolveMediaPaths } from '@gadget-bidding/shared';
import { SOCKET_URL } from '../constants/config';

/**
 * Every photo we upload (listing photos, avatars, business documents, case and report photos):
 * at most 2,000 px wide, JPEG at 0.82. Phone cameras take 4,000+ px photos of several MB; this
 * keeps uploads quick on mobile data and under the server's size limits. HEIC becomes JPEG.
 */
export const UPLOAD_MAX_WIDTH = 2000;
export const UPLOAD_JPEG_QUALITY = 0.82;

/** A picked photo, ready to upload: resized (when wider than 2,000 px) and JPEG. */
export async function prepareUploadPhoto(photo: { uri: string; width?: number | null }): Promise<{ uri: string }> {
  const width = photo.width ?? (await imageWidth(photo.uri));
  const actions = width && width > UPLOAD_MAX_WIDTH ? [{ resize: { width: UPLOAD_MAX_WIDTH } }] : [];
  const out = await ImageManipulator.manipulateAsync(photo.uri, actions, {
    compress: UPLOAD_JPEG_QUALITY,
    format: ImageManipulator.SaveFormat.JPEG,
  });
  return { uri: out.uri };
}

/** The photo's width in pixels, or undefined when it can't be read (it's then sent as it is, as JPEG). */
const imageWidth = (uri: string) =>
  new Promise<number | undefined>(resolve => Image.getSize(uri, w => resolve(w), () => resolve(undefined)));

/** Normalize a device photo (including iOS HEIC) for upload: JPEG, at most 2,000 px wide. */
export async function toJpegUri(uri: string): Promise<string> {
  return (await prepareUploadPhoto({ uri })).uri;
}

export async function toJpegUris(uris: string[]): Promise<string[]> {
  return Promise.all(uris.map(uri => toJpegUri(uri)));
}

/** Resolve API-hosted upload paths for the current device/environment. */
export function mediaUrl(url: string | undefined | null): string {
  return resolveMediaUrl(url, SOCKET_URL);
}

export function mediaUrls(urls: string[] | undefined | null): string[] {
  return resolveMediaPaths(urls, SOCKET_URL);
}

/**
 * For lists and grids: a Cloudinary copy sized for `points` on screen (times the screen's pixel
 * density), in the best format for this phone. Detail screens use mediaUrl (full size). Our own
 * /uploads files and anything not on Cloudinary come back as mediaUrl would give them.
 */
export function thumbUrl(url: string | undefined | null, points: number): string {
  return cloudinaryThumb(mediaUrl(url), points * Math.min(3, PixelRatio.get()));
}
