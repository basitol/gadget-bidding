import { query, transaction } from '../../config/database';
import config from '../../config';
import {
  Gadget,
  CreateGadgetRequest,
  GadgetStatus,
} from '@gadget-bidding/shared';
import { normalizeMediaPaths, listingDisclosures } from '@gadget-bidding/shared';
import logger from '../../utils/logger';
import * as notificationService from '../notification/notification.service';
import { deleteAssetsByUrl } from '../media/cloudinary.service';
import fs from 'fs';
import path from 'path';
import { sellerCode } from '../buyer/sellerSummary.service';

/**
 * The full IMEI / serial and its hash are staff-only (admin listing review). Raw `g.*` /
 * `RETURNING *` rows go through this before they leave the service.
 */
export const stripPrivate = <T extends Record<string, any>>(g: T): Omit<T, 'device_identifier' | 'device_identifier_hash'> => {
  if (!g) return g;
  const { device_identifier: _id, device_identifier_hash: _hash, ...rest } = g;
  return rest;
};

/** A warranty end date only means something for a seller or manufacturer warranty. */
const cleanSpecifications = <T extends Record<string, unknown> | undefined>(specs: T): T => {
  if (!specs || !('warranty_until' in specs)) return specs;
  const { warranty_until, ...rest } = specs;
  const keep =
    warranty_until &&
    (specs.warranty === 'seller' || specs.warranty === 'manufacturer');
  return (keep ? { ...rest, warranty_until } : rest) as T;
};

export const TURNED_DOWN_MESSAGE = 'This listing was turned down, so it can’t be sent again. Contact support if you think that’s wrong.';

/** Who decided and what they picked (admin Listing review). */
export type ReviewMeta = {
  reviewerId?: string | null;
  /** Reviewer checklist items ticked (approve). */
  checklist?: string[];
  /** Change-request reason codes (send back). */
  reasons?: string[];
  note?: string | null;
};

/**
 * One row in listing_reviews, inside the decision's transaction and before the gadget changes, so
 * queued_at is the time it entered the queue (its updated_at until now).
 */
const recordReview = async (
  client: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  gadgetId: string,
  decision: 'approved' | 'changes_requested' | 'rejected',
  review: ReviewMeta
) => {
  await client.query(
    `INSERT INTO listing_reviews (gadget_id, reviewer_id, decision, reasons, note, checklist, queued_at)
     SELECT g.id, $2, $3, $4, $5, $6, g.updated_at FROM gadgets g WHERE g.id = $1`,
    [
      gadgetId,
      review.reviewerId ?? null,
      decision,
      review.reasons ?? [],
      review.note?.trim() ? review.note.trim().slice(0, 1000) : null,
      review.checklist ?? [],
    ]
  );
};

/**
 * Create a new gadget listing
 */
export const createGadget = async (
  sellerId: string,
  data: CreateGadgetRequest
): Promise<Gadget> => {
  const initialStatus: GadgetStatus = 'pending';

  const result = await query(
    `INSERT INTO gadgets
     (seller_id, category_id, title, description, brand, model, condition, specifications, images, status,
      auction_starting_price, auction_reserve_price, auction_buy_now_price, auction_bid_increment,
      auction_duration_hours, auction_start_now)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
     RETURNING *`,
    [
      sellerId,
      data.category_id,
      data.title,
      data.description,
      data.brand || null,
      data.model || null,
      data.condition,
      JSON.stringify(cleanSpecifications(data.specifications) || {}),
      normalizeMediaPaths(data.images),
      initialStatus,
      data.auction_starting_price ?? null,
      data.auction_reserve_price ?? null,
      data.auction_buy_now_price ?? null,
      data.auction_bid_increment ?? null,
      data.auction_duration_hours ?? null,
      data.auction_start_now ?? true,
    ]
  );

  logger.info(
    `Gadget created: ${result[0].id} by ${sellerId} (status=${initialStatus})`
  );

  notificationService
    .notifyBackofficeGadgetSubmitted(result[0].id, result[0].title)
    .catch(error => {
      logger.error(
        'Failed to notify backoffice about gadget submission:',
        error
      );
    });

  return stripPrivate(result[0]) as Gadget;
};

/**
 * Get gadget by ID
 */
export const getGadgetById = async (
  gadgetId: string
): Promise<Gadget | null> => {
  const result = await query(
    `SELECT g.*, gc.name as category_name, gc.slug as category_slug
     FROM gadgets g
     LEFT JOIN gadget_categories gc ON g.category_id = gc.id
     WHERE g.id = $1`,
    [gadgetId]
  );

  if (!result.length) return null;
  const g = withSellerCode(stripPrivate(result[0]));
  return { ...g, disclosures: listingDisclosures(g.specifications) };
};

/** Listings show the seller's public code, never the account name. */
const withSellerCode = (g: any) => ({ ...g, seller_name: g.seller_id ? sellerCode(g.seller_id) : null });

/**
 * Get gadgets with filters and pagination
 */
export const getGadgets = async (filters: {
  category_id?: string;
  status?: GadgetStatus;
  statuses?: GadgetStatus[];
  seller_id?: string;
  search?: string;
  condition?: string;
  page?: number;
  limit?: number;
}): Promise<{ gadgets: Gadget[]; total: number }> => {
  const page = filters.page || 1;
  const limit = filters.limit || 20;
  const offset = (page - 1) * limit;

  let whereConditions: string[] = [];
  let params: any[] = [];
  let paramIndex = 1;

  // Build WHERE conditions
  if (filters.category_id) {
    whereConditions.push(`g.category_id = $${paramIndex}`);
    params.push(filters.category_id);
    paramIndex++;
  }

  if (filters.status) {
    whereConditions.push(`g.status = $${paramIndex}`);
    params.push(filters.status);
    paramIndex++;
  } else if (filters.statuses?.length) {
    whereConditions.push(`g.status = ANY($${paramIndex}::text[])`);
    params.push(filters.statuses);
    paramIndex++;
  }

  if (filters.seller_id) {
    whereConditions.push(`g.seller_id = $${paramIndex}`);
    params.push(filters.seller_id);
    paramIndex++;
  }

  if (filters.condition) {
    whereConditions.push(`g.condition = $${paramIndex}`);
    params.push(filters.condition);
    paramIndex++;
  }

  if (filters.search) {
    whereConditions.push(
      `(g.title ILIKE $${paramIndex} OR g.description ILIKE $${paramIndex} OR g.brand ILIKE $${paramIndex})`
    );
    params.push(`%${filters.search}%`);
    paramIndex++;
  }

  const whereClause =
    whereConditions.length > 0 ? `WHERE ${whereConditions.join(' AND ')}` : '';

  // Get total count
  const countQuery = `
    SELECT COUNT(*) as total
    FROM gadgets g
    ${whereClause}
  `;

  const countResult = await query(countQuery, params);
  const total = parseInt(countResult[0].total);

  // Get gadgets
  const gadgetsQuery = `
    SELECT g.*, gc.name as category_name, gc.slug as category_slug
    FROM gadgets g
    LEFT JOIN gadget_categories gc ON g.category_id = gc.id
    ${whereClause}
    ORDER BY g.created_at DESC
    LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
  `;

  const gadgets = (await query(gadgetsQuery, [...params, limit, offset])).map(g => withSellerCode(stripPrivate(g)));

  return { gadgets, total };
};

/**
 * Update gadget
 */
export const updateGadget = async (
  gadgetId: string,
  sellerId: string,
  updates: Partial<CreateGadgetRequest>
): Promise<Gadget> => {
  return transaction(async client => {
    // Verify ownership
    const gadgetResult = await client.query(
      'SELECT * FROM gadgets WHERE id = $1 AND seller_id = $2',
      [gadgetId, sellerId]
    );

    if (gadgetResult.rows.length === 0) {
      throw new Error('Gadget not found or unauthorized');
    }

    const gadget = gadgetResult.rows[0];

    // Can only update gadgets that are pending or rejected
    if (gadget.status !== 'pending' && gadget.status !== 'rejected') {
      throw new Error('Can only update pending or rejected gadgets');
    }
    if (gadget.rejection_final) {
      throw new Error(TURNED_DOWN_MESSAGE);
    }

    // Build update query
    const updateFields: string[] = [];
    const values: any[] = [];
    let paramIndex = 1;

    if (updates.title) {
      updateFields.push(`title = $${paramIndex}`);
      values.push(updates.title);
      paramIndex++;
    }

    if (updates.category_id) {
      updateFields.push(`category_id = $${paramIndex}`);
      values.push(updates.category_id);
      paramIndex++;
    }

    if (updates.description) {
      updateFields.push(`description = $${paramIndex}`);
      values.push(updates.description);
      paramIndex++;
    }

    if (updates.brand !== undefined) {
      updateFields.push(`brand = $${paramIndex}`);
      values.push(updates.brand);
      paramIndex++;
    }

    if (updates.model !== undefined) {
      updateFields.push(`model = $${paramIndex}`);
      values.push(updates.model);
      paramIndex++;
    }

    if (updates.condition) {
      updateFields.push(`condition = $${paramIndex}`);
      values.push(updates.condition);
      paramIndex++;
    }

    if (updates.specifications) {
      updateFields.push(`specifications = $${paramIndex}`);
      values.push(JSON.stringify(cleanSpecifications(updates.specifications)));
      paramIndex++;
    }

    if (updates.images) {
      updateFields.push(`images = $${paramIndex}`);
      values.push(updates.images);
      paramIndex++;
    }

    if (updates.auction_starting_price !== undefined) {
      updateFields.push(`auction_starting_price = $${paramIndex}`);
      values.push(updates.auction_starting_price);
      paramIndex++;
    }

    if (updates.auction_reserve_price !== undefined) {
      updateFields.push(`auction_reserve_price = $${paramIndex}`);
      values.push(updates.auction_reserve_price);
      paramIndex++;
    }

    if (updates.auction_buy_now_price !== undefined) {
      updateFields.push(`auction_buy_now_price = $${paramIndex}`);
      values.push(updates.auction_buy_now_price);
      paramIndex++;
    }

    if (updates.auction_bid_increment !== undefined) {
      updateFields.push(`auction_bid_increment = $${paramIndex}`);
      values.push(updates.auction_bid_increment);
      paramIndex++;
    }

    if (updates.auction_duration_hours !== undefined) {
      updateFields.push(`auction_duration_hours = $${paramIndex}`);
      values.push(updates.auction_duration_hours);
      paramIndex++;
    }

    if (updates.auction_start_now !== undefined) {
      updateFields.push(`auction_start_now = $${paramIndex}`);
      values.push(updates.auction_start_now);
      paramIndex++;
    }

    if (updateFields.length === 0) {
      throw new Error('No fields to update');
    }

    // Reset to pending status when updated
    updateFields.push(`status = 'pending'`);
    updateFields.push(`rejection_reason = NULL`);
    updateFields.push(`change_reasons = '{}'`);
    updateFields.push(`updated_at = NOW()`);

    values.push(gadgetId, sellerId);

    const updateQuery = `
      UPDATE gadgets
      SET ${updateFields.join(', ')}
      WHERE id = $${paramIndex} AND seller_id = $${paramIndex + 1}
      RETURNING *
    `;

    const result = await client.query(updateQuery, values);

    logger.info(`Gadget updated: ${gadgetId}`);

    return stripPrivate(result.rows[0]) as Gadget;
  });
};

/**
 * Delete gadget (soft delete by setting status)
 */
export const deleteGadget = async (
  gadgetId: string,
  sellerId: string
): Promise<void> => {
  let images: string[] = [];

  await transaction(async client => {
    // Check if gadget has active auction
    const auctionResult = await client.query(
      `SELECT * FROM auctions WHERE gadget_id = $1 AND status IN ('scheduled', 'active')`,
      [gadgetId]
    );

    if (auctionResult.rows.length > 0) {
      throw new Error('Cannot delete gadget with active auction');
    }

    // Fetch images for cleanup after the row is removed
    const gadgetResult = await client.query(
      'SELECT images FROM gadgets WHERE id = $1 AND seller_id = $2',
      [gadgetId, sellerId]
    );

    if (gadgetResult.rows.length === 0) {
      throw new Error('Gadget not found or unauthorized');
    }

    images = gadgetResult.rows[0].images ?? [];

    await client.query(
      'DELETE FROM gadgets WHERE id = $1 AND seller_id = $2 RETURNING id',
      [gadgetId, sellerId]
    );

    logger.info(`Gadget deleted: ${gadgetId}`);
  });

  // Best-effort media cleanup after the row is gone
  if (images.length > 0) {
    await deleteAssetsByUrl(images);
    for (const image of images) {
      if (!image.startsWith('/uploads/')) continue;
      try {
        fs.unlinkSync(path.join(process.cwd(), image.replace(/^\/+/, '')));
      } catch {
        // Local file already gone or not present
      }
    }
  }
};

/**
 * Approve gadget (admin only). When the listing carries auction configuration,
 * the auction is created and goes live as part of the same transaction and the
 * gadget is marked 'listed' so it becomes visible on the public feed.
 */
export const approveGadget = async (gadgetId: string, review: ReviewMeta = {}): Promise<Gadget> => {
  const gadget = await transaction(async client => {
    // Row lock: a second reviewer's approve / send-back waits, then finds it already decided.
    const gadgetResult = await client.query(
      `SELECT * FROM gadgets WHERE id = $1 AND status = 'pending' FOR UPDATE`,
      [gadgetId]
    );

    if (gadgetResult.rows.length === 0) {
      throw new Error('Gadget not found or already processed');
    }

    const existing = gadgetResult.rows[0];
    await recordReview(client, gadgetId, 'approved', review);

    // Auction config captured at listing time -> create the auction and go live
    const hasAuctionConfig =
      existing.auction_starting_price != null &&
      existing.auction_duration_hours != null;

    if (hasAuctionConfig) {
      const startNow = existing.auction_start_now !== false;
      const startTime = startNow
        ? new Date()
        : new Date(Date.now() + 24 * 60 * 60 * 1000);
      const endTime = new Date(
        startTime.getTime() +
          Number(existing.auction_duration_hours) * 60 * 60 * 1000
      );

      await client.query(
        `INSERT INTO auctions
         (gadget_id, seller_id, starting_price, reserve_price, current_price,
          bid_increment, buy_now_price, start_time, end_time, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          existing.id,
          existing.seller_id,
          existing.auction_starting_price,
          existing.auction_reserve_price || null,
          existing.auction_starting_price,
          existing.auction_bid_increment ?? config.minBidIncrement,
          existing.auction_buy_now_price || null,
          startTime,
          endTime,
          startNow ? 'active' : 'scheduled',
        ]
      );

      await client.query(
        `UPDATE gadgets
         SET status = 'listed', updated_at = NOW()
         WHERE id = $1`,
        [gadgetId]
      );
    } else {
      await client.query(
        `UPDATE gadgets
         SET status = 'approved', updated_at = NOW()
         WHERE id = $1`,
        [gadgetId]
      );
    }

    const updated = await client.query('SELECT * FROM gadgets WHERE id = $1', [
      gadgetId,
    ]);

    return stripPrivate(updated.rows[0]) as Gadget;
  });

  logger.info(
    `Gadget approved: ${gadgetId}${gadget.status === 'listed' ? ' (auction live)' : ''}`
  );

  if (gadget.status === 'listed') {
    import('../seller/sellerAlerts')
      .then(a => a.notifySellerListingApproved(gadgetId))
      .catch(error => {
        logger.error('Failed to notify seller about live listing:', error);
      });
  }

  return gadget;
};

/**
 * Send a listing back to the seller (admin only). By default they can fix it and send it again
 * ("Changes requested"); `final` turns it down for good (status stays 'rejected', rejection_final).
 */
export const rejectGadget = async (
  gadgetId: string,
  reason: string,
  review: ReviewMeta & { final?: boolean } = {}
): Promise<Gadget> => {
  const final = review.final === true;
  const rejected = await transaction(async client => {
    const found = await client.query(`SELECT id FROM gadgets WHERE id = $1 AND status = 'pending' FOR UPDATE`, [gadgetId]);
    if (found.rows.length === 0) {
      throw new Error('Gadget not found or already processed');
    }
    await recordReview(client, gadgetId, final ? 'rejected' : 'changes_requested', review);
    const result = await client.query(
      `UPDATE gadgets
       SET status = 'rejected', rejection_reason = $2, change_reasons = $3, rejection_final = $4, updated_at = NOW()
       WHERE id = $1 AND status = 'pending'
       RETURNING *`,
      [gadgetId, reason, final ? [] : review.reasons ?? [], final]
    );
    return stripPrivate(result.rows[0]) as Gadget;
  });

  logger.info(`Gadget ${final ? 'turned down' : 'sent back'}: ${gadgetId}`);

  import('../seller/sellerAlerts')
    .then(a =>
      final ? a.notifySellerListingTurnedDown(gadgetId, reason) : a.notifySellerChangesRequested(gadgetId, reason)
    )
    .catch(error => {
      logger.error('Failed to notify seller about rejected listing:', error);
    });

  return rejected;
};

/**
 * Get seller's gadgets
 */
export const getSellerGadgets = async (
  sellerId: string,
  page: number = 1,
  limit: number = 20
): Promise<{ gadgets: Gadget[]; total: number }> => {
  return getGadgets({ seller_id: sellerId, page, limit });
};
