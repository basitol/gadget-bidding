import { body, param, query } from 'express-validator';

/** Our own upload paths: local disk (/uploads/…) or this account's Cloudinary folder. */
const isOwnUploadUrl = (value: unknown): boolean => {
  if (typeof value !== 'string') return false;
  const url = value.trim();
  if (url.startsWith('/uploads/') && !url.includes('..')) return true;
  const cloud = process.env.CLOUDINARY_CLOUD_NAME;
  return Boolean(cloud) && url.startsWith(`https://res.cloudinary.com/${cloud}/`);
};

/**
 * Validate order ID param
 */
export const validateOrderId = [
  param('orderId')
    .notEmpty()
    .withMessage('Order ID is required')
    .isUUID()
    .withMessage('Invalid order ID'),
];

/**
 * Validate order number param
 */
export const validateOrderNumber = [
  param('orderNumber')
    .notEmpty()
    .withMessage('Order number is required')
    .matches(/^GB-[A-Z0-9]+-[A-Z0-9]+$/)
    .withMessage('Invalid order number format'),
];

const normalizeNgPhone = (value: unknown): string => {
  const raw = String(value ?? '').trim();
  const digits = raw.replace(/\D/g, '');
  if (digits.startsWith('234') && digits.length === 13) return `+${digits}`;
  if (digits.startsWith('0') && digits.length === 11) {
    return `+234${digits.slice(1)}`;
  }
  if (digits.length === 10) return `+234${digits}`;
  return raw.startsWith('+') ? raw : `+${digits}`;
};

/**
 * Validate shipping address
 * Accepts flat body or `{ shipping_address: {...} }`
 */
export const validateShippingAddress = [
  param('orderId')
    .notEmpty()
    .withMessage('Order ID is required')
    .isUUID()
    .withMessage('Invalid order ID'),
  body().custom((_, { req }) => {
    if (
      req.body?.shipping_address &&
      typeof req.body.shipping_address === 'object'
    ) {
      req.body = { ...req.body.shipping_address };
    }
    return true;
  }),
  body('full_name')
    .notEmpty()
    .withMessage('Full name is required')
    .isLength({ min: 2, max: 100 })
    .withMessage('Full name must be between 2 and 100 characters'),
  body('phone_number')
    .notEmpty()
    .withMessage('Phone number is required')
    .customSanitizer(normalizeNgPhone)
    .matches(/^\+234[0-9]{10}$/)
    .withMessage(
      'Phone number must be a valid Nigerian number (e.g. 08012345678)'
    ),
  body('address_line1')
    .notEmpty()
    .withMessage('Address line 1 is required')
    .isLength({ min: 5, max: 200 })
    .withMessage('Address must be between 5 and 200 characters'),
  body('address_line2')
    .optional({ values: 'falsy' })
    .isLength({ max: 200 })
    .withMessage('Address line 2 must be less than 200 characters'),
  body('city')
    .notEmpty()
    .withMessage('City is required')
    .isLength({ min: 2, max: 100 })
    .withMessage('City must be between 2 and 100 characters'),
  body('state')
    .notEmpty()
    .withMessage('State is required')
    .isLength({ min: 2, max: 100 })
    .withMessage('State must be between 2 and 100 characters'),
  body('postal_code')
    .optional({ values: 'falsy' })
    .isLength({ max: 20 })
    .withMessage('Postal code must be less than 20 characters'),
  body('country')
    .optional({ values: 'falsy' })
    .default('Nigeria')
    .isLength({ max: 100 })
    .withMessage('Country must be less than 100 characters'),
  body('delivery_note')
    .optional({ values: 'falsy' })
    .isString()
    .trim()
    .isLength({ max: 200 })
    .withMessage('Keep the note for the rider under 200 characters'),
  body('label')
    .optional({ values: 'falsy' })
    .isString()
    .trim()
    .isLength({ max: 80 })
    .withMessage('Address label must be less than 80 characters'),
];

/**
 * Validate fulfillment status update
 */
export const validateFulfillmentUpdate = [
  param('orderId')
    .notEmpty()
    .withMessage('Order ID is required')
    .isUUID()
    .withMessage('Invalid order ID'),
  body('status')
    .notEmpty()
    .withMessage('Status is required')
    .isIn(['sent_to_backoffice', 'cancelled'])
    .withMessage('Invalid fulfillment status'),
];

export const validateDisputeCreate = [
  param('orderId')
    .notEmpty()
    .withMessage('Order ID is required')
    .isUUID()
    .withMessage('Invalid order ID'),
  body('dispute_type')
    .notEmpty()
    .withMessage('Dispute type is required')
    .isIn([
      'item_not_received',
      'item_damaged',
      'item_not_as_described',
      'not_working',
      'missing_parts',
      'wrong_item',
      'fraud',
      'other',
    ])
    .withMessage('Invalid dispute type'),
  body('description')
    .trim()
    .isLength({ min: 20, max: 1000 })
    .withMessage('Tell us a little more (20 characters or more)'),
  body('evidence').optional().isArray({ max: 4 }).withMessage('Add up to 4 photos'),
  // Only photos uploaded through our own upload endpoint (local /uploads/ or our Cloudinary
  // account): a buyer-supplied link would open for sellers and staff from inside the case.
  body('evidence.*')
    .optional()
    .isString()
    .isLength({ max: 1000 })
    .custom(isOwnUploadUrl)
    .withMessage('Add the photos through the app.'),
];

/**
 * Validate orders query params
 */
export const validateOrdersQuery = [
  query('status')
    .optional()
    .isIn([
      'pending',
      'processing',
      'sent_to_backoffice',
      'received_by_backoffice',
      'shipped',
      'delivered',
      'cancelled',
    ])
    .withMessage('Invalid fulfillment status'),
  query('page')
    .optional()
    .isInt({ min: 1 })
    .withMessage('Page must be a positive integer'),
  query('limit')
    .optional()
    .isInt({ min: 1, max: 100 })
    .withMessage('Limit must be between 1 and 100'),
];
