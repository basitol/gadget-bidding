/**
 * Staging/test baseline: one admin (Super admin), one approved seller, one buyer, core categories,
 * the buyer's default address and one low-price demo auction. Idempotent: an account is found by its email
 * or its phone and updated (an older seed's +234 phone is replaced by the +999 one).
 *
 * This repo is public, so nothing here has a usable default:
 * - every password comes from env (STAGING_SEED_{ADMIN,SELLER,BUYER}_PASSWORD) and is never printed;
 * - phones must be +999 numbers (no country has that code, so a live SMS key can't reach a stranger);
 * - emails must be reserved test addresses (@example.com or @gadgetbid.test), which receive nothing,
 *   OR tagged copies of one inbox you own: STAGING_SEED_OWN_INBOX=you@gmail.com makes the accounts
 *   you+admin@gmail.com, you+seller@gmail.com and you+buyer@gmail.com. Gmail (and Outlook, iCloud, Fastmail)
 *   deliver "you+anything@" to "you@", so emailed codes (password reset, 2-step) reach you. Any other
 *   address is refused, so nobody else's inbox gets mail.
 *
 *   cd packages/backend
 *   STAGING_SEED_CONFIRM=seed-gadgetbid-staging \
 *   STAGING_SEED_ADMIN_PASSWORD=… STAGING_SEED_SELLER_PASSWORD=… STAGING_SEED_BUYER_PASSWORD=… \
 *   pnpm seed:staging
 */
import 'dotenv/config';
import prisma, { disconnectDatabase } from '../config/prisma';
import { hashPassword } from '../utils/password';

type SeedKey = 'ADMIN' | 'SELLER' | 'BUYER';

type SeedUserConfig = {
  key: SeedKey;
  phoneNumber: string;
  email: string;
  fullName: string;
  password: string;
  role: 'admin' | 'seller' | 'bidder';
  walletBalance: number;
};

// No country uses +999, so these numbers can't belong to a real person.
const TEST_PHONE = /^\+999\d{7,12}$/;
const TEST_EMAIL = /^[^@\s]+@(example\.com|gadgetbid\.test)$/i;

type OwnInbox = { local: string; domain: string };
const escapeRegExp = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** STAGING_SEED_OWN_INBOX: one plain address the person running the seed owns, e.g. you@gmail.com. */
const ownInboxFromEnv = (): OwnInbox | null => {
  const raw = process.env.STAGING_SEED_OWN_INBOX?.trim();
  if (!raw) return null;
  const match = /^([^@\s+]+)@([^@\s]+\.[^@\s]+)$/.exec(raw);
  if (!match) {
    throw new Error(
      'STAGING_SEED_OWN_INBOX must be one plain address you own, like you@gmail.com (no "+")'
    );
  }
  return { local: match[1].toLowerCase(), domain: match[2].toLowerCase() };
};

/** A reserved test address, or the own inbox itself / a "+tag" copy of it. Nothing else. */
const allowedEmail = (email: string, inbox: OwnInbox | null) =>
  TEST_EMAIL.test(email) ||
  (!!inbox &&
    new RegExp(
      `^${escapeRegExp(inbox.local)}(\\+[a-z0-9._-]+)?@${escapeRegExp(inbox.domain)}$`,
      'i'
    ).test(email));
// Stricter than the app's sign-up rule: these accounts sit on reachable servers, one of them an admin.
const STRONG_PASSWORD = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).{10,}$/;
// The old defaults were published in this repo: never accept them.
const PUBLISHED_PASSWORDS = new Set([
  'AdminTest123!',
  'SellerTest123!',
  'BuyerTest123!',
]);

const numberFromEnv = (name: string, fallback: number) => {
  const value = process.env[name];
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative number`);
  }
  return parsed;
};

const boolFromEnv = (name: string, fallback: boolean) => {
  const value = process.env[name];
  if (value === undefined) return fallback;
  return ['1', 'true', 'yes', 'y'].includes(value.toLowerCase());
};

const requireSeedConfirmation = () => {
  if (process.env.STAGING_SEED_CONFIRM !== 'seed-gadgetbid-staging') {
    throw new Error(
      'Refusing to seed. Set STAGING_SEED_CONFIRM=seed-gadgetbid-staging to confirm this is an intended test/staging seed.'
    );
  }
};

const seedUserFromEnv = (
  key: SeedKey,
  role: SeedUserConfig['role'],
  defaults: { phone: string; email: string; name: string; wallet: number },
  inbox: OwnInbox | null
): SeedUserConfig => {
  const env = (field: string) =>
    process.env[`STAGING_SEED_${key}_${field}`]?.trim();

  const phoneNumber = env('PHONE') || defaults.phone;
  if (!TEST_PHONE.test(phoneNumber)) {
    throw new Error(
      `STAGING_SEED_${key}_PHONE must be a +999 test number (e.g. ${defaults.phone}), never a real one`
    );
  }
  const defaultEmail = inbox
    ? `${inbox.local}+${key.toLowerCase()}@${inbox.domain}`
    : defaults.email;
  const email = (env('EMAIL') || defaultEmail).toLowerCase();
  if (!allowedEmail(email, inbox)) {
    throw new Error(
      inbox
        ? `STAGING_SEED_${key}_EMAIL must be ${inbox.local}+something@${inbox.domain} (your own inbox) or end in @example.com / @gadgetbid.test`
        : `STAGING_SEED_${key}_EMAIL must end in @example.com or @gadgetbid.test (or set STAGING_SEED_OWN_INBOX to use your own inbox)`
    );
  }
  const password = process.env[`STAGING_SEED_${key}_PASSWORD`];
  if (!password) {
    throw new Error(
      `STAGING_SEED_${key}_PASSWORD is required (no default: this repo is public)`
    );
  }
  if (PUBLISHED_PASSWORDS.has(password)) {
    throw new Error(
      `STAGING_SEED_${key}_PASSWORD is a password published in this repo. Pick a new one.`
    );
  }
  if (!STRONG_PASSWORD.test(password)) {
    throw new Error(
      `STAGING_SEED_${key}_PASSWORD needs at least 10 characters with upper case, lower case and a number`
    );
  }

  return {
    key,
    phoneNumber,
    email,
    fullName: env('NAME') || defaults.name,
    password,
    role,
    walletBalance: numberFromEnv(`STAGING_SEED_${key}_WALLET`, defaults.wallet),
  };
};

const seedUsersFromEnv = (): SeedUserConfig[] => {
  const inbox = ownInboxFromEnv();
  return [
    seedUserFromEnv(
      'ADMIN',
      'admin',
      {
        phone: '+999000000001',
        email: 'admin@gadgetbid.test',
        name: 'Gadgets Bidding Admin',
        wallet: 0,
      },
      inbox
    ),
    seedUserFromEnv(
      'SELLER',
      'seller',
      {
        phone: '+999000000002',
        email: 'seller@gadgetbid.test',
        name: 'Gadgets Bidding Test Seller',
        wallet: 0,
      },
      inbox
    ),
    seedUserFromEnv(
      'BUYER',
      'bidder',
      {
        phone: '+999000000003',
        email: 'buyer@gadgetbid.test',
        name: 'Gadgets Bidding Test Buyer',
        wallet: 10000,
      },
      inbox
    ),
  ];
};

const categories = [
  {
    name: 'Smartphones',
    slug: 'smartphones',
    description: 'iPhone, Android phones, and mobile devices',
  },
  {
    name: 'Laptops',
    slug: 'laptops',
    description: 'MacBooks, Windows laptops, and workstations',
  },
  {
    name: 'Tablets',
    slug: 'tablets',
    description: 'iPads, Android tablets, and hybrid devices',
  },
  {
    name: 'Smartwatches',
    slug: 'smartwatches',
    description: 'Apple Watch, Wear OS, and fitness watches',
  },
  {
    name: 'Headphones',
    slug: 'headphones',
    description: 'Earbuds, headphones, and audio accessories',
  },
  {
    name: 'Gaming',
    slug: 'gaming',
    description: 'Consoles, handhelds, and gaming accessories',
  },
  {
    name: 'Accessories',
    slug: 'accessories',
    description: 'Chargers, cases, cables, and gadget accessories',
  },
];

const upsertSeedUser = async (
  config: SeedUserConfig,
  superAdminRoleId: string
) => {
  const passwordHash = await hashPassword(config.password);
  const now = new Date();
  // Admins need a team role (Settings › Team) to open any admin page; sellers need KYB approved.
  const roleFields = {
    adminRoleId: config.role === 'admin' ? superAdminRoleId : null,
    ...(config.role === 'seller'
      ? {
          sellerKybStatus: 'approved',
          sellerKybSubmittedAt: now,
          sellerKybReviewedAt: now,
        }
      : {}),
  };
  // The same seed account may come back with a new email (own inbox switched on/off) or a new phone
  // (older +234 seed), so find it by either.
  const matches = await prisma.user.findMany({
    where: {
      OR: [{ email: config.email }, { phoneNumber: config.phoneNumber }],
    },
    select: { id: true },
  });
  if (matches.length > 1) {
    throw new Error(
      `${config.email} and ${config.phoneNumber} belong to two different accounts. Change STAGING_SEED_${config.key}_PHONE or _EMAIL.`
    );
  }
  const user = await prisma.user.upsert({
    where: { id: matches[0]?.id ?? '00000000-0000-0000-0000-000000000000' },
    create: {
      phoneNumber: config.phoneNumber,
      email: config.email,
      fullName: config.fullName,
      passwordHash,
      role: config.role,
      isVerified: true,
      isActive: true,
      ...roleFields,
      wallet: {
        create: {
          balance: config.walletBalance,
          currency: 'NGN',
          isLocked: false,
        },
      },
    },
    update: {
      email: config.email,
      phoneNumber: config.phoneNumber,
      fullName: config.fullName,
      passwordHash,
      role: config.role,
      isVerified: true,
      isActive: true,
      ...roleFields,
      updatedAt: now,
    },
    include: { wallet: true },
  });

  await prisma.wallet.upsert({
    where: { userId: user.id },
    create: {
      userId: user.id,
      balance: config.walletBalance,
      currency: 'NGN',
      isLocked: false,
    },
    update: {
      balance: config.walletBalance,
      currency: 'NGN',
      isLocked: false,
      updatedAt: now,
    },
  });

  if (config.role === 'seller') {
    const application = {
      status: 'approved',
      businessName: 'Gadgets Bidding Test Store',
      ownerName: config.fullName,
      plaza: 'Otigba Tech Plaza',
      shopNumber: 'TEST-1',
      businessPhone: config.phoneNumber,
      area: 'Computer Village, Ikeja',
      categories: ['Phones', 'Audio'],
      numberCheck: 'matched',
      rulesAcceptedAt: now,
      submittedAt: now,
      decidedAt: now,
      approvalSeenAt: now,
    };
    await prisma.sellerApplication.upsert({
      where: { userId: user.id },
      create: { userId: user.id, ...application },
      update: application,
    });
  }

  return user;
};

const seedCategories = async () => {
  for (const category of categories) {
    await prisma.gadgetCategory.upsert({
      where: { slug: category.slug },
      create: { ...category, isActive: true },
      update: { ...category, isActive: true },
    });
  }
};

const seedBuyerAddress = async (buyer: SeedUserConfig & { id: string }) => {
  const existing = await prisma.userAddress.findFirst({
    where: { userId: buyer.id, isDefault: true },
  });

  const data = {
    label: 'Home',
    fullName: buyer.fullName,
    phoneNumber: buyer.phoneNumber,
    addressLine1: '1 Test Street',
    addressLine2: 'Near Gadgets Bidding staging office',
    city: 'Ikeja',
    state: 'Lagos',
    postalCode: '100001',
    country: 'Nigeria',
    isDefault: true,
  };

  if (existing) {
    await prisma.userAddress.update({ where: { id: existing.id }, data });
    return;
  }

  await prisma.userAddress.create({ data: { ...data, userId: buyer.id } });
};

const seedDemoAuction = async (sellerId: string) => {
  const category = await prisma.gadgetCategory.findUnique({
    where: { slug: 'smartphones' },
  });
  if (!category) throw new Error('Smartphones category was not seeded');

  const existingGadget = await prisma.gadget.findFirst({
    where: { sellerId, title: 'Staging Test iPhone 12 64GB' },
    include: { auctions: { orderBy: { createdAt: 'desc' }, take: 1 } },
  });
  const existingAuction = existingGadget?.auctions[0];

  const now = new Date();
  const endTime = new Date(now.getTime() + 24 * 60 * 60 * 1000);

  const gadget =
    existingGadget ||
    (await prisma.gadget.create({
      data: {
        sellerId,
        categoryId: category.id,
        title: 'Staging Test iPhone 12 64GB',
        description:
          'Staging-only test listing for buyer, seller, admin, payment, and notification smoke tests.',
        brand: 'Apple',
        model: 'iPhone 12',
        condition: 'excellent',
        specifications: {
          storage: '64GB',
          color: 'Blue',
          testOnly: true,
        },
        images: [
          'https://images.unsplash.com/photo-1603891128711-11b4b03bb138?w=1200',
        ],
        status: 'approved',
      },
    }));

  if (existingAuction) {
    await prisma.auction.update({
      where: { id: existingAuction.id },
      data: {
        startingPrice: 1000,
        currentPrice: 1000,
        bidIncrement: 500,
        buyNowPrice: 5000,
        startTime: new Date(now.getTime() - 5 * 60 * 1000),
        endTime,
        status: 'active',
        totalBids: 0,
        winnerId: null,
      },
    });
    return existingAuction.id;
  }

  const auction = await prisma.auction.create({
    data: {
      gadgetId: gadget.id,
      sellerId,
      startingPrice: 1000,
      currentPrice: 1000,
      bidIncrement: 500,
      buyNowPrice: 5000,
      startTime: new Date(now.getTime() - 5 * 60 * 1000),
      endTime,
      status: 'active',
      totalBids: 0,
    },
  });

  return auction.id;
};

const main = async () => {
  requireSeedConfirmation();
  // Check every input before writing anything.
  const users = seedUsersFromEnv();

  const superAdminRole = await prisma.adminRole.findFirst({
    where: { isSuper: true },
    select: { id: true },
  });
  if (!superAdminRole) {
    throw new Error(
      'No Super admin role in this database. Run pnpm db:migrate (the admin team roles migration creates it).'
    );
  }

  console.log('Seeding Gadgets Bidding staging baseline...');

  await seedCategories();

  const seededUsers = [];
  for (const config of users) {
    const user = await upsertSeedUser(config, superAdminRole.id);
    seededUsers.push({ ...config, id: user.id });
  }

  const buyer = seededUsers.find(user => user.role === 'bidder');
  const seller = seededUsers.find(user => user.role === 'seller');
  if (!buyer || !seller) throw new Error('Buyer or seller seed user missing');

  await seedBuyerAddress(buyer);

  let auctionId: string | undefined;
  if (boolFromEnv('STAGING_SEED_CREATE_AUCTION', true)) {
    auctionId = await seedDemoAuction(seller.id);
  }

  console.log(
    '\nSeed complete. Test accounts (passwords are the STAGING_SEED_*_PASSWORD values you set):'
  );
  for (const user of seededUsers) {
    console.log(
      `- ${user.role}: ${user.email} / ${user.phoneNumber} (${user.fullName})`
    );
  }
  if (auctionId) {
    console.log(`- demo auction: ${auctionId}`);
  }
  console.log('\nUse these only for staging/internal testing.');
};

main()
  .catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await disconnectDatabase();
  });
