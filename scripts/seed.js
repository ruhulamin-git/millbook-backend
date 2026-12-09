/**
 * Database Seed Script - MillBooks Flour Mill ERP
 *
 * Creates the default Mill organization, default RBAC roles, demo accounts,
 * units, product categories, mill items (Wheat/Atta/Maida/Suji/Bran/Dust),
 * chart of accounts, financial accounts, and settings.
 *
 * Run with: npm run db:seed
 */

const bcrypt = require('bcryptjs');
const { randomUUID } = require('crypto');
const { runInTransaction } = require('./db');

const DEMO_PASSWORD = process.env.SEED_PASSWORD || 'password123';

const ALL_PERMISSIONS = [
  'dashboard:view',
  'customer:view', 'customer:create', 'customer:edit', 'customer:delete',
  'supplier:view', 'supplier:create', 'supplier:edit', 'supplier:delete',
  'product:view', 'product:create', 'product:edit', 'product:delete',
  'category:view', 'category:manage',
  'pricing:view', 'pricing:edit_rate', 'pricing:edit_costs',
  'purchase:view', 'purchase:create', 'purchase:void',
  'production:view', 'production:create',
  'sale:view', 'sale:create', 'sale:void', 'sale:return',
  'stock:view', 'stock:adjust', 'stocktake:view', 'stocktake:create', 'stocktake:approve',
  'payment:view', 'payment:create',
  'expense:view', 'expense:create', 'expense:delete', 'salary:manage',
  'account:view', 'account:manage', 'account:transfer', 'account:reconcile',
  'investor:view', 'investor:manage',
  'closing:view', 'closing:submit', 'closing:approve',
  'correction:view', 'correction:create', 'correction:approve',
  'alert:view', 'alert:ack',
  'report:view', 'audit:view',
  'role:manage', 'user:manage', 'settings:manage',
];

const DEFAULT_ROLES = [
  {
    name: 'Owner',
    description: 'Full unrestricted control over all mill operations, finance, approvals, roles, and settings.',
    isSystemDefault: true,
    permissions: ALL_PERMISSIONS,
  },
  {
    name: 'Manager',
    description: 'Day-to-day mill operations: purchases, milling, sales, collections, expenses, and daily closing submission.',
    isSystemDefault: true,
    permissions: [
      'dashboard:view',
      'customer:view', 'customer:create', 'customer:edit',
      'supplier:view', 'supplier:create', 'supplier:edit',
      'product:view', 'category:view', 'pricing:view', 'pricing:edit_rate',
      'purchase:view', 'purchase:create',
      'production:view', 'production:create',
      'sale:view', 'sale:create', 'sale:return',
      'stock:view', 'stocktake:view', 'stocktake:create',
      'payment:view', 'payment:create',
      'expense:view', 'expense:create',
      'closing:view', 'closing:submit',
      'correction:view', 'correction:create',
      'alert:view', 'alert:ack', 'report:view',
    ],
  },
  {
    name: 'Accountant',
    description: 'Collections, expenses, cash & bank accounts, reconciliations, P&L reports, and closing review.',
    isSystemDefault: false,
    permissions: [
      'dashboard:view', 'customer:view', 'supplier:view', 'product:view', 'category:view', 'pricing:view',
      'purchase:view', 'sale:view', 'stock:view',
      'payment:view', 'payment:create', 'expense:view', 'expense:create',
      'account:view', 'account:transfer', 'account:reconcile',
      'closing:view', 'closing:submit', 'correction:view', 'correction:create', 'alert:view', 'report:view',
    ],
  },
  {
    name: 'Store Keeper',
    description: 'Wheat receiving, milling batches, live stock balances, and physical stock counts.',
    isSystemDefault: false,
    permissions: [
      'dashboard:view', 'supplier:view', 'product:view',
      'purchase:view', 'purchase:create', 'production:view', 'production:create',
      'stock:view', 'stocktake:view', 'stocktake:create', 'alert:view',
    ],
  },
  {
    name: 'Viewer',
    description: 'Read-only visibility across dashboards, ledgers, inventory, and reports.',
    isSystemDefault: false,
    permissions: ALL_PERMISSIONS.filter((p) => p.endsWith(':view')),
  },
];

runInTransaction('MillBooks Seed', async (client) => {
  // 1. Organization
  let orgRow = (await client.query(`SELECT id, name FROM "Organization" ORDER BY "createdAt" ASC LIMIT 1`)).rows[0];
  if (!orgRow) {
    const id = randomUUID();
    orgRow = (
      await client.query(
        `INSERT INTO "Organization" ("id", "name", "address", "phone") VALUES ($1, $2, $3, $4) RETURNING id, name`,
        [id, 'MillBooks Flour Mill', 'Narayanganj, Dhaka', '01700-000000']
      )
    ).rows[0];
    console.log(`✓ Created Organization: ${orgRow.name}`);
  } else {
    console.log(`✓ Using Organization: ${orgRow.name}`);
  }
  const orgId = orgRow.id;

  // 2. Default Roles (preserve existing customizations on re-deploy)
  const roleIds = {};
  for (const r of DEFAULT_ROLES) {
    let res = await client.query(
      `INSERT INTO "CustomRole" ("id", "organizationId", "name", "description", "isSystemDefault", "isActive", "permissions")
       VALUES ($1, $2, $3, $4, $5, true, $6::jsonb)
       ON CONFLICT ("organizationId", "name") DO NOTHING
       RETURNING id`,
      [randomUUID(), orgId, r.name, r.description, r.isSystemDefault, JSON.stringify(r.permissions)]
    );
    if (!res.rows[0]) {
      res = await client.query(
        `SELECT id FROM "CustomRole" WHERE "organizationId" = $1 AND "name" = $2 LIMIT 1`,
        [orgId, r.name]
      );
    }
    roleIds[r.name] = res.rows[0].id;
    console.log(`  ✓ Role: ${r.name} (${r.permissions.length} permissions)`);
  }

  // 3. Default Super Admin (Owner) User & Membership (never overwrites existing password/profile)
  const hash = await bcrypt.hash(DEMO_PASSWORD, 10);
  const users = [
    { email: 'owner@millbooks.com', name: 'Mill Owner', phone: '01700000001', role: 'OWNER', roleName: 'Owner' },
  ];

  for (const u of users) {
    let uRes = await client.query(
      `INSERT INTO "User" ("id", "email", "name", "phone", "passwordHash", "isActive")
       VALUES ($1, $2, $3, $4, $5, true)
       ON CONFLICT ("email") DO NOTHING
       RETURNING id`,
      [randomUUID(), u.email, u.name, u.phone, hash]
    );
    const created = Boolean(uRes.rows[0]);
    if (!created) {
      uRes = await client.query(`SELECT id FROM "User" WHERE "email" = $1 LIMIT 1`, [u.email]);
    }
    const userId = uRes.rows[0].id;
    await client.query(
      `INSERT INTO "Membership" ("id", "userId", "organizationId", "role", "customRoleId", "boardView")
       VALUES ($1, $2, $3, $4::"Role", $5, false)
       ON CONFLICT ("userId", "organizationId") DO NOTHING`,
      [randomUUID(), userId, orgId, u.role, roleIds[u.roleName]]
    );
    console.log(`  ✓ User: ${u.email.padEnd(28)} → ${u.roleName} (${created ? 'created' : 'already exists, kept'})`);
  }

  // 4. Units
  const unitDefs = [
    { code: 'kg', name: 'Kilogram', factor: 1, isBase: true },
    { code: 'bag', name: '50 kg bag', factor: 50, isBase: false },
    { code: 'ton', name: 'Metric ton', factor: 1000, isBase: false },
  ];
  let kgUnitId;
  for (const u of unitDefs) {
    let res = await client.query(
      `INSERT INTO "Unit" ("id", "organizationId", "code", "name", "toBaseFactor", "isBase")
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT ("organizationId", "code") DO NOTHING
       RETURNING id`,
      [randomUUID(), orgId, u.code, u.name, u.factor, u.isBase]
    );
    if (!res.rows[0]) {
      res = await client.query(
        `SELECT id FROM "Unit" WHERE "organizationId" = $1 AND "code" = $2 LIMIT 1`,
        [orgId, u.code]
      );
    }
    if (u.code === 'kg') kgUnitId = res.rows[0].id;
  }

  // 5. Product Categories & Products
  const catMap = {};
  for (const c of [
    { name: 'Raw', nameBn: 'কাঁচামাল' },
    { name: 'Finished', nameBn: 'প্রস্তুত পণ্য' },
    { name: 'By-product', nameBn: 'উপজাত' },
  ]) {
    let res = await client.query(
      `INSERT INTO "ProductCategory" ("id", "organizationId", "name", "nameBn")
       VALUES ($1, $2, $3, $4)
       ON CONFLICT ("organizationId", "name") DO NOTHING
       RETURNING id`,
      [randomUUID(), orgId, c.name, c.nameBn]
    );
    if (!res.rows[0]) {
      res = await client.query(
        `SELECT id FROM "ProductCategory" WHERE "organizationId" = $1 AND "name" = $2 LIMIT 1`,
        [orgId, c.name]
      );
    }
    catMap[c.name] = res.rows[0].id;
  }

  const products = [
    { code: 'WHEAT', nameEn: 'Wheat', nameBn: 'গম', cat: 'Raw', type: 'RAW_MATERIAL', rate: 4300, purchasable: true, sellable: false, producible: false },
    { code: 'ATTA', nameEn: 'Atta', nameBn: 'আটা', cat: 'Finished', type: 'FINISHED_GOOD', rate: 6200, purchasable: false, sellable: true, producible: true },
    { code: 'MAIDA', nameEn: 'Maida', nameBn: 'ময়দা', cat: 'Finished', type: 'FINISHED_GOOD', rate: 6600, purchasable: false, sellable: true, producible: true },
    { code: 'SUJI', nameEn: 'Suji', nameBn: 'সুজি', cat: 'Finished', type: 'FINISHED_GOOD', rate: 7000, purchasable: false, sellable: true, producible: true },
    { code: 'BRAN', nameEn: 'Bran / Chokor', nameBn: 'ভুসি', cat: 'By-product', type: 'BY_PRODUCT', rate: 3000, purchasable: false, sellable: true, producible: true },
    { code: 'DUST', nameEn: 'Flour Dust', nameBn: 'ময়দার গুঁড়া', cat: 'By-product', type: 'WASTE', rate: 1200, purchasable: false, sellable: true, producible: true },
  ];

  for (const p of products) {
    let res = await client.query(
      `INSERT INTO "Product" ("id", "organizationId", "code", "nameEn", "nameBn", "categoryId", "type", "baseUnitId", "bagKg", "defaultRatePaisa", "purchasable", "sellable", "producible", "tracked", "isActive")
       VALUES ($1, $2, $3, $4, $5, $6, $7::"ProductType", $8, 50, $9, $10, $11, $12, true, true)
       ON CONFLICT ("organizationId", "code") DO NOTHING
       RETURNING id`,
      [randomUUID(), orgId, p.code, p.nameEn, p.nameBn, catMap[p.cat], p.type, kgUnitId, p.rate, p.purchasable, p.sellable, p.producible]
    );
    if (!res.rows[0]) {
      res = await client.query(
        `SELECT id FROM "Product" WHERE "organizationId" = $1 AND "code" = $2 LIMIT 1`,
        [orgId, p.code]
      );
    }
    await client.query(
      `INSERT INTO "InventoryBalance" ("organizationId", "productId", "qtyBaseKg", "valuePaisa")
       VALUES ($1, $2, 0, 0) ON CONFLICT ("organizationId", "productId") DO NOTHING`,
      [orgId, res.rows[0].id]
    );
  }
  console.log('✓ Units, Product Categories & Mill Products seeded');

  // 6. Chart of Accounts (Expense Categories)
  const coa = [
    ['Administrative salaries', '6110', 'ADMIN', 'EXPENSE'],
    ['Office rent', '6120', 'ADMIN', 'EXPENSE'],
    ['Office utilities', '6130', 'ADMIN', 'EXPENSE'],
    ['Professional & audit fees', '6160', 'ADMIN', 'EXPENSE'],
    ['Sales commission', '6210', 'SELLING', 'EXPENSE'],
    ['Delivery & distribution', '6230', 'SELLING', 'EXPENSE'],
    ['Factory utilities', '6300', 'FACTORY_OVERHEAD', 'EXPENSE'],
    ['Factory maintenance', '6310', 'FACTORY_OVERHEAD', 'EXPENSE'],
    ['Depreciation', '6400', 'DEPRECIATION', 'EXPENSE'],
    ['Bank charges', '6510', 'FINANCE', 'EXPENSE'],
    ['Income tax', '9100', 'TAX', 'EXPENSE'],
    ['Direct labor', '5200', 'DIRECT_PRODUCTION', 'EXPENSE'],
    ['Production electricity', '5300', 'DIRECT_PRODUCTION', 'EXPENSE'],
    ['Production fuel', '5400', 'DIRECT_PRODUCTION', 'EXPENSE'],
    ['Packaging materials', '5500', 'DIRECT_PRODUCTION', 'EXPENSE'],
    ['Other income', '4300', 'OTHER_OPERATING_INCOME', 'INCOME'],
  ];
  for (const [name, code, group, dir] of coa) {
    await client.query(
      `INSERT INTO "ExpenseCategory" ("id", "organizationId", "name", "code", "pnlGroup", "direction")
       VALUES ($1, $2, $3, $4, $5::"PnlGroup", $6)
       ON CONFLICT ("organizationId", "name") DO NOTHING`,
      [randomUUID(), orgId, name, code, group, dir]
    );
  }

  // 7. Financial Accounts & Default Settings
  for (const [name, type] of [['Cash in hand', 'CASH'], ['Bank account', 'BANK']]) {
    await client.query(
      `INSERT INTO "FinancialAccount" ("id", "organizationId", "name", "type", "openingPaisa")
       VALUES ($1, $2, $3, $4::"AccountType", 0)
       ON CONFLICT ("organizationId", "name") DO NOTHING`,
      [randomUUID(), orgId, name, type]
    );
  }
  for (const [key, value] of [
    ['EXTRACTION_MIN', '68'],
    ['EXTRACTION_MAX', '78'],
    ['TAX_RATE_PCT', '15'],
    ['NEGATIVE_STOCK_POLICY', 'BLOCK'],
    ['CREDIT_CHECK', 'WARN'],
  ]) {
    await client.query(
      `INSERT INTO "AppSetting" ("organizationId", "key", "value")
       VALUES ($1, $2, $3)
       ON CONFLICT ("organizationId", "key") DO NOTHING`,
      [orgId, key, value]
    );
  }

  console.log('\n✅ MillBooks Seed Complete!');
  console.log(`🔑 Super Admin Login (Password: ${DEMO_PASSWORD})`);
  console.log('   Owner:      owner@millbooks.com');
});

