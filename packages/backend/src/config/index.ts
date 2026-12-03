import dotenv from 'dotenv';
import path from 'path';

// Load packages/backend/.env (works from src/ and dist/)
const backendEnvPath = path.resolve(__dirname, '../../.env');
dotenv.config({ path: backendEnvPath });

const appEnv = process.env.APP_ENV || process.env.NODE_ENV || 'development';

// Deployed (staging/production) services must fail fast on missing secrets and
// enforce strict security settings regardless of the NODE_ENV value, since
// Render does not set NODE_ENV automatically. APP_ENV is the source of truth.
const isDeployed = ['staging', 'production'].includes(appEnv);

/** '15m' → 900. Null when it isn't a whole number plus s/m/h/d (or plain seconds). */
export const expiryToSeconds = (value: string): number | null => {
  const m = /^(\d+)\s*([smhd]?)$/i.exec(String(value).trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = (m[2] || 's').toLowerCase();
  return n * (unit === 'd' ? 86_400 : unit === 'h' ? 3_600 : unit === 'm' ? 60 : 1);
};

/** A token lifetime from the env, never longer than `maxSeconds` (the cap when unset, unreadable or longer). */
function capExpiry(raw: string | undefined, cap: string, maxSeconds: number): string {
  const value = raw?.trim();
  if (!value) return cap;
  const seconds = expiryToSeconds(value);
  return seconds !== null && seconds > 0 && seconds <= maxSeconds ? value : cap;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

interface Config {
  // Server
  appEnv: string;
  nodeEnv: string;
  isDeployed: boolean;
  port: number;
  apiVersion: string;

  // Database
  database: {
    url: string;
    host: string;
    port: number;
    name: string;
    user: string;
    password: string;
    poolMin: number;
    poolMax: number;
    poolAcquireTimeoutMs: number;
  };

  // Redis
  redis: {
    url: string;
    host: string;
    port: number;
  };

  // JWT
  jwt: {
    secret: string;
    refreshSecret: string;
    /** App (buyer, seller, staff) access tokens. */
    accessExpiry: string;
    /** Team (admin dashboard) access tokens: shorter. */
    adminAccessExpiry: string;
    refreshExpiry: string;
  };

  // Payment Gateways
  paystack: {
    secretKey: string;
    publicKey: string;
    webhookUrl: string;
  };

  monnify: {
    apiKey: string;
    secretKey: string;
    contractCode: string;
    baseUrl: string;
    webhookUrl: string;
  };

  // SMS (Termii)
  termii: {
    apiKey: string;
    senderId: string;
    apiUrl: string;
  };

  // Email (Resend)
  email: {
    resendApiKey: string;
    from: string;
    /** Where replies go ("reply to this email" in suspensions, refunds, KYB). Empty = no Reply-To. */
    replyTo: string;
  };

  // Cloudinary
  cloudinary: {
    cloudName: string;
    apiKey: string;
    apiSecret: string;
  };

  // App URLs
  frontendUrl: string;
  backendUrl: string;
  mobileAppUrl: string;
  corsOrigins: string[];

  // Social auth (Google / Apple)
  google: {
    clientIds: string[];
  };
  apple: {
    clientIds: string[];
  };

  // Security
  bcryptSaltRounds: number;
  otpExpiryMinutes: number;
  rateLimitWindowMs: number;
  rateLimitMaxRequests: number;
  rateLimitReadMaxRequests: number;
  rateLimitWriteMaxRequests: number;
  rateLimitAuthMaxRequests: number;
  rateLimitAuthSessionMaxRequests: number;
  rateLimitOtpMaxRequests: number;
  rateLimitCodeSendMaxRequests: number;
  rateLimitBidMaxRequests: number;
  rateLimitWalletFundingMaxRequests: number;
  rateLimitWalletWithdrawalMaxRequests: number;
  rateLimitPaymentVerificationMaxRequests: number;
  rateLimitSupportMessageMaxRequests: number;
  rateLimitNotificationMutationMaxRequests: number;
  rateLimitAdminMutationMaxRequests: number;

  // Platform Settings
  platformFeePercentage: number;
  /** Flat delivery charge (₦) added to every won order. */
  deliveryFee: number;
  minBidIncrement: number;
  defaultAuctionDurationHours: number;
  autoExtendMinutes: number;

  // File Upload
  maxFileSizeMB: number;
  allowedImageTypes: string[];
  /** Photos one listing (and one upload request) can carry. Never below 12 (the listing flow's limit). */
  maxImagesPerGadget: number;

  /** Serial / IMEI lookup adapter (services/gadget/deviceLookup.service.ts). 'none' = off. */
  deviceLookupProvider: string;

  // Logging
  logLevel: string;
  logFilePath: string;
}

const config: Config = {
  // Server
  appEnv,
  nodeEnv: process.env.NODE_ENV || 'development',
  isDeployed,
  port: parseInt(process.env.PORT || '3000', 10),
  apiVersion: process.env.API_VERSION || 'v1',

  // Database — DATABASE_URL is the single source of truth for Prisma
  database: {
    url: process.env.DATABASE_URL || '',
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    name: process.env.DB_NAME || 'gadget_bidding',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || '',
    poolMin: parseInt(process.env.DB_POOL_MIN || '2', 10),
    // The one pg pool (Prisma + raw SQL, config/database.ts): most connections it opens.
    poolMax: Math.max(1, parseInt(process.env.DB_POOL_MAX || '20', 10) || 20),
    // How long a query or transaction waits for a free connection before it fails.
    poolAcquireTimeoutMs: Math.max(
      100,
      parseInt(process.env.DB_POOL_ACQUIRE_TIMEOUT_MS || '5000', 10) || 5000
    ),
  },

  // Redis — optional: empty means no Redis (config/redis.ts). Needed again for ROADMAP #14.
  redis: {
    url: process.env.REDIS_URL?.trim() || '',
    host: process.env.REDIS_HOST || 'localhost',
    port: parseInt(process.env.REDIS_PORT || '6379', 10),
  },

  // JWT
  jwt: {
    secret: isDeployed
      ? requireEnv('JWT_SECRET')
      : process.env.JWT_SECRET || 'jwt_secret_change_this',
    refreshSecret: isDeployed
      ? requireEnv('JWT_REFRESH_SECRET')
      : process.env.JWT_REFRESH_SECRET || 'refresh_secret_change_this',
    // The app and the dashboard both refresh on a 401 (mobile api.ts, admin api.ts). Capped: a longer
    // value (an old "24h") falls back to the cap rather than stopping the server.
    accessExpiry: capExpiry(process.env.JWT_ACCESS_EXPIRY, '1h', 3600),
    adminAccessExpiry: capExpiry(process.env.JWT_ADMIN_ACCESS_EXPIRY, '15m', 900),
    refreshExpiry: process.env.JWT_REFRESH_EXPIRY || '30d',
  },

  // Payment Gateways
  paystack: {
    secretKey: process.env.PAYSTACK_SECRET_KEY || '',
    publicKey: process.env.PAYSTACK_PUBLIC_KEY || '',
    webhookUrl: process.env.PAYSTACK_WEBHOOK_URL || '',
  },

  monnify: {
    apiKey: process.env.MONNIFY_API_KEY || '',
    secretKey: process.env.MONNIFY_SECRET_KEY || '',
    contractCode: process.env.MONNIFY_CONTRACT_CODE || '',
    baseUrl: process.env.MONNIFY_BASE_URL || 'https://sandbox.monnify.com',
    webhookUrl: process.env.MONNIFY_WEBHOOK_URL || '',
  },

  // SMS (Termii)
  termii: {
    apiKey: process.env.TERMII_API_KEY || '',
    senderId: process.env.TERMII_SENDER_ID || 'N-Alert',
    apiUrl: process.env.TERMII_API_URL || 'https://v3.api.termii.com/api',
  },

  // Email (Resend)
  email: {
    resendApiKey: process.env.RESEND_API_KEY || '',
    from: process.env.EMAIL_FROM || 'Gadgets Bidding <noreply@gadgetsbidding.com>',
    replyTo: process.env.EMAIL_REPLY_TO || '',
  },

  // Cloudinary
  cloudinary: {
    cloudName: process.env.CLOUDINARY_CLOUD_NAME || '',
    apiKey: process.env.CLOUDINARY_API_KEY || '',
    apiSecret: process.env.CLOUDINARY_API_SECRET || '',
  },

  // App URLs
  frontendUrl: process.env.FRONTEND_URL || 'http://localhost:3000',
  backendUrl: process.env.BACKEND_URL || process.env.FRONTEND_URL || 'http://localhost:3000',
  mobileAppUrl: process.env.MOBILE_APP_URL || 'gadgetbid://',
  corsOrigins: Array.from(
    new Set(
      [
        process.env.FRONTEND_URL || 'http://localhost:3000',
        process.env.MOBILE_APP_URL || 'gadgetbid://',
        ...(process.env.CORS_ORIGINS || '')
          .split(',')
          .map(origin => origin.trim())
          .filter(Boolean),
      ]
    )
  ),

  // Social auth — comma-separated client IDs (web/android/iOS) that are
  // allowed to mint login tokens for this app.
  google: {
    clientIds: (process.env.GOOGLE_CLIENT_IDS || '')
      .split(',')
      .map(id => id.trim())
      .filter(Boolean),
  },
  apple: {
    clientIds: (process.env.APPLE_CLIENT_IDS || '')
      .split(',')
      .map(id => id.trim())
      .filter(Boolean),
  },

  // Security
  bcryptSaltRounds: parseInt(process.env.BCRYPT_SALT_ROUNDS || '10', 10),
  otpExpiryMinutes: parseInt(process.env.OTP_EXPIRY_MINUTES || '10', 10),
  rateLimitWindowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '900000', 10),
  rateLimitMaxRequests: parseInt(
    process.env.RATE_LIMIT_MAX_REQUESTS || '100',
    10
  ),
  rateLimitReadMaxRequests: parseInt(
    process.env.RATE_LIMIT_READ_MAX_REQUESTS || '1000',
    10
  ),
  rateLimitWriteMaxRequests: parseInt(
    process.env.RATE_LIMIT_WRITE_MAX_REQUESTS || '300',
    10
  ),
  rateLimitAuthMaxRequests: parseInt(
    process.env.RATE_LIMIT_AUTH_MAX_REQUESTS || '20',
    10
  ),
  rateLimitAuthSessionMaxRequests: parseInt(
    process.env.RATE_LIMIT_AUTH_SESSION_MAX_REQUESTS || '120',
    10
  ),
  rateLimitOtpMaxRequests: parseInt(
    process.env.RATE_LIMIT_OTP_MAX_REQUESTS || '20',
    10
  ),
  rateLimitCodeSendMaxRequests: parseInt(
    process.env.RATE_LIMIT_CODE_SEND_MAX_REQUESTS || '6',
    10
  ),
  rateLimitBidMaxRequests: parseInt(
    process.env.RATE_LIMIT_BID_MAX_REQUESTS || '60',
    10
  ),
  rateLimitWalletFundingMaxRequests: parseInt(
    process.env.RATE_LIMIT_WALLET_FUNDING_MAX_REQUESTS || '10',
    10
  ),
  rateLimitWalletWithdrawalMaxRequests: parseInt(
    process.env.RATE_LIMIT_WALLET_WITHDRAWAL_MAX_REQUESTS || '10',
    10
  ),
  rateLimitPaymentVerificationMaxRequests: parseInt(
    process.env.RATE_LIMIT_PAYMENT_VERIFICATION_MAX_REQUESTS || '60',
    10
  ),
  rateLimitSupportMessageMaxRequests: parseInt(
    process.env.RATE_LIMIT_SUPPORT_MESSAGE_MAX_REQUESTS || '30',
    10
  ),
  rateLimitNotificationMutationMaxRequests: parseInt(
    process.env.RATE_LIMIT_NOTIFICATION_MUTATION_MAX_REQUESTS || '120',
    10
  ),
  rateLimitAdminMutationMaxRequests: parseInt(
    process.env.RATE_LIMIT_ADMIN_MUTATION_MAX_REQUESTS || '120',
    10
  ),

  // Platform Settings
  platformFeePercentage: parseFloat(process.env.PLATFORM_FEE_PERCENTAGE || '5'),
  deliveryFee: parseFloat(process.env.DELIVERY_FEE_NGN || '3500'),
  minBidIncrement: parseInt(process.env.MIN_BID_INCREMENT || '100', 10),
  defaultAuctionDurationHours: parseInt(
    process.env.DEFAULT_AUCTION_DURATION_HOURS || '24',
    10
  ),
  autoExtendMinutes: parseInt(process.env.AUTO_EXTEND_MINUTES || '5', 10),

  // File Upload
  maxFileSizeMB: parseInt(process.env.MAX_FILE_SIZE_MB || '5', 10),
  allowedImageTypes: (
    process.env.ALLOWED_IMAGE_TYPES || 'image/jpeg,image/png,image/webp'
  ).split(','),
  maxImagesPerGadget: Math.max(12, parseInt(process.env.MAX_IMAGES_PER_GADGET || '12', 10) || 12),

  deviceLookupProvider: (process.env.DEVICE_LOOKUP_PROVIDER || 'none').trim().toLowerCase(),

  // Logging
  logLevel: process.env.LOG_LEVEL || 'info',
  logFilePath: process.env.LOG_FILE_PATH || 'logs/app.log',
};

export default config;
