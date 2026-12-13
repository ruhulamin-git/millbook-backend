/**
 * Database Migration Script - MillBooks Flour Mill ERP
 *
 * Idempotent PostgreSQL schema creation (no Prisma).
 * Safe to re-run on existing or empty databases.
 *
 * Run with: npm run db:migrate
 */

const { runInTransaction } = require('./db');

async function ensureEnum(client, name, values) {
  const list = values.map((v) => `'${v}'`).join(', ');
  await client.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = '${name}') THEN
        CREATE TYPE "${name}" AS ENUM (${list});
      END IF;
    END $$;
  `);
  for (const v of values) {
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_enum e
          JOIN pg_type t ON e.enumtypid = t.oid
          WHERE t.typname = '${name}' AND e.enumlabel = '${v}'
        ) THEN
          ALTER TYPE "${name}" ADD VALUE '${v}';
        END IF;
      END $$;
    `);
  }
}

runInTransaction('MillBooks Migration', async (client) => {
  // ============================================================
  // 0. ENUMS
  // ============================================================
  await ensureEnum(client, 'Role', ['OWNER', 'DIRECTOR', 'MANAGER', 'ACCOUNTANT']);
  await ensureEnum(client, 'PartyType', ['CUSTOMER', 'SUPPLIER', 'BOTH']);
  await ensureEnum(client, 'ProductType', ['RAW_MATERIAL', 'FINISHED_GOOD', 'BY_PRODUCT', 'WASTE']);
  await ensureEnum(client, 'MovementType', [
    'PURCHASE_IN', 'PRODUCTION_CONSUMPTION', 'PRODUCTION_OUTPUT', 'SALE_OUT',
    'RETURN_IN', 'RETURN_OUT', 'STOCK_ADJUSTMENT', 'REVERSAL',
    'OPENING', 'DAMAGE', 'WASTAGE', 'OTHER_IN', 'OTHER_OUT',
  ]);
  await ensureEnum(client, 'DocStatus', ['DRAFT', 'FINAL', 'VOID']);
  await ensureEnum(client, 'CorrectionStatus', ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED']);
  await ensureEnum(client, 'ClosingStatus', ['OPEN', 'SUBMITTED', 'APPROVED', 'REOPEN_REQUESTED', 'REOPENED', 'REJECTED']);
  await ensureEnum(client, 'AlertSeverity', ['INFO', 'WARNING', 'CRITICAL']);
  await ensureEnum(client, 'AlertStatus', ['OPEN', 'ACKNOWLEDGED', 'RESOLVED']);
  await ensureEnum(client, 'AccountType', ['CASH', 'BANK', 'BKASH', 'NAGAD', 'OTHER_MOBILE_WALLET']);
  await ensureEnum(client, 'AccountTxnType', ['OPENING_BALANCE', 'RECEIPT', 'PAYMENT', 'TRANSFER_IN', 'TRANSFER_OUT', 'ADJUSTMENT', 'REVERSAL']);
  await ensureEnum(client, 'CapitalTxnType', ['INITIAL_INVESTMENT', 'TOP_UP', 'CAPITAL_WITHDRAWAL', 'ADJUSTMENT']);
  await ensureEnum(client, 'PayoutStatus', ['DUE', 'PARTIAL', 'PAID', 'OVERDUE']);
  await ensureEnum(client, 'PnlGroup', [
    'DIRECT_PRODUCTION', 'ADMIN', 'SELLING', 'FACTORY_OVERHEAD', 'DEPRECIATION',
    'FINANCE', 'TAX', 'OTHER_OPERATING_INCOME', 'NON_OPERATING_INCOME', 'NON_OPERATING_EXPENSE',
  ]);
  console.log('✓ enums ready');

  // ============================================================
  // 1. ORGANIZATION, USERS, CUSTOM ROLES & MEMBERSHIPS
  // ============================================================
  await client.query(`
    CREATE TABLE IF NOT EXISTS "Organization" (
      "id" TEXT PRIMARY KEY,
      "name" TEXT NOT NULL,
      "address" TEXT,
      "phone" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS "Organization_name_idx" ON "Organization"("name");
  `);
  console.log('✓ Organization table ready');

  await client.query(`
    CREATE TABLE IF NOT EXISTS "User" (
      "id" TEXT PRIMARY KEY,
      "email" TEXT NOT NULL UNIQUE,
      "name" TEXT NOT NULL,
      "phone" TEXT,
      "passwordHash" TEXT NOT NULL,
      "isActive" BOOLEAN NOT NULL DEFAULT true,
      "deletedAt" TIMESTAMP(3),
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "phone" TEXT;
  `);
  console.log('✓ User table ready');

  await client.query(`
    CREATE TABLE IF NOT EXISTS "CustomRole" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "name" TEXT NOT NULL,
      "description" TEXT,
      "isSystemDefault" BOOLEAN NOT NULL DEFAULT false,
      "isActive" BOOLEAN NOT NULL DEFAULT true,
      "permissions" JSONB NOT NULL DEFAULT '[]'::jsonb,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE ("organizationId", "name")
    );
    CREATE INDEX IF NOT EXISTS "CustomRole_organizationId_idx" ON "CustomRole"("organizationId");
  `);
  console.log('✓ CustomRole table ready');

  await client.query(`
    CREATE TABLE IF NOT EXISTS "Membership" (
      "id" TEXT PRIMARY KEY,
      "userId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "role" "Role" NOT NULL DEFAULT 'MANAGER',
      "customRoleId" TEXT REFERENCES "CustomRole"("id") ON DELETE SET NULL,
      "boardView" BOOLEAN NOT NULL DEFAULT false,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE ("userId", "organizationId")
    );
    ALTER TABLE "Membership" ADD COLUMN IF NOT EXISTS "customRoleId" TEXT REFERENCES "CustomRole"("id") ON DELETE SET NULL;
    CREATE INDEX IF NOT EXISTS "Membership_organizationId_idx" ON "Membership"("organizationId");
    CREATE INDEX IF NOT EXISTS "Membership_userId_idx" ON "Membership"("userId");
    CREATE INDEX IF NOT EXISTS "Membership_customRoleId_idx" ON "Membership"("customRoleId");
  `);
  console.log('✓ Membership table ready');

  // ============================================================
  // 2. MASTERS: PRODUCT CATEGORIES, UNITS, PRODUCTS, PARTIES
  // ============================================================
  await client.query(`
    CREATE TABLE IF NOT EXISTS "ProductCategory" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "name" TEXT NOT NULL,
      "nameBn" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE ("organizationId", "name")
    );
    CREATE INDEX IF NOT EXISTS "ProductCategory_organizationId_idx" ON "ProductCategory"("organizationId");
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "Unit" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "code" TEXT NOT NULL,
      "name" TEXT NOT NULL,
      "nameBn" TEXT,
      "toBaseFactor" DECIMAL(18,6) NOT NULL,
      "isBase" BOOLEAN NOT NULL DEFAULT false,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE ("organizationId", "code")
    );
    CREATE INDEX IF NOT EXISTS "Unit_organizationId_idx" ON "Unit"("organizationId");
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "UnitConversion" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "fromUnitId" TEXT NOT NULL REFERENCES "Unit"("id") ON DELETE CASCADE,
      "toUnitId" TEXT NOT NULL REFERENCES "Unit"("id") ON DELETE CASCADE,
      "factor" DECIMAL(18,6) NOT NULL,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE ("organizationId", "fromUnitId", "toUnitId")
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "Product" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "code" TEXT NOT NULL,
      "nameEn" TEXT NOT NULL,
      "nameBn" TEXT,
      "categoryId" TEXT REFERENCES "ProductCategory"("id") ON DELETE SET NULL,
      "type" "ProductType" NOT NULL DEFAULT 'FINISHED_GOOD',
      "baseUnitId" TEXT NOT NULL REFERENCES "Unit"("id") ON DELETE RESTRICT,
      "bagKg" DECIMAL(18,3),
      "isActive" BOOLEAN NOT NULL DEFAULT true,
      "sellable" BOOLEAN NOT NULL DEFAULT true,
      "purchasable" BOOLEAN NOT NULL DEFAULT false,
      "producible" BOOLEAN NOT NULL DEFAULT false,
      "tracked" BOOLEAN NOT NULL DEFAULT true,
      "defaultRatePaisa" BIGINT NOT NULL DEFAULT 0,
      "reorderKg" DECIMAL(18,3),
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE ("organizationId", "code")
    );
    ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "bagKg" DECIMAL(18,3);
    CREATE INDEX IF NOT EXISTS "Product_organizationId_idx" ON "Product"("organizationId");
    CREATE INDEX IF NOT EXISTS "Product_type_idx" ON "Product"("type");
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "Party" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "code" TEXT NOT NULL,
      "name" TEXT NOT NULL,
      "type" "PartyType" NOT NULL DEFAULT 'CUSTOMER',
      "phone" TEXT,
      "email" TEXT,
      "address" TEXT,
      "contactPerson" TEXT,
      "shopName" TEXT,
      "nid" TEXT,
      "area" TEXT,
      "district" TEXT,
      "customerType" TEXT,
      "openingPaisa" BIGINT NOT NULL DEFAULT 0,
      "openingIsPayable" BOOLEAN NOT NULL DEFAULT false,
      "creditLimitPaisa" BIGINT NOT NULL DEFAULT 0,
      "isActive" BOOLEAN NOT NULL DEFAULT true,
      "notes" TEXT,
      "createdById" TEXT,
      "updatedById" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE ("organizationId", "code")
    );
    ALTER TABLE "Party" ADD COLUMN IF NOT EXISTS "shopName" TEXT;
    ALTER TABLE "Party" ADD COLUMN IF NOT EXISTS "nid" TEXT;
    ALTER TABLE "Party" ADD COLUMN IF NOT EXISTS "area" TEXT;
    ALTER TABLE "Party" ADD COLUMN IF NOT EXISTS "district" TEXT;
    ALTER TABLE "Party" ADD COLUMN IF NOT EXISTS "customerType" TEXT;
    ALTER TABLE "Party" ADD COLUMN IF NOT EXISTS "createdById" TEXT;
    ALTER TABLE "Party" ADD COLUMN IF NOT EXISTS "updatedById" TEXT;
    CREATE INDEX IF NOT EXISTS "Party_organizationId_idx" ON "Party"("organizationId");
    CREATE INDEX IF NOT EXISTS "Party_type_idx" ON "Party"("type");
    CREATE INDEX IF NOT EXISTS "Party_name_idx" ON "Party"("name");
    CREATE INDEX IF NOT EXISTS "Party_phone_idx" ON "Party"("phone");
    ALTER TABLE "Party" ADD COLUMN IF NOT EXISTS "slug" TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS "Party_org_slug_idx" ON "Party"("organizationId", "slug") WHERE "slug" IS NOT NULL;
  `);

  // Backfill human-readable unique slugs for existing Party rows
  const missingSlugs = (
    await client.query(`SELECT "id", "organizationId", "name", "code" FROM "Party" WHERE "slug" IS NULL ORDER BY "createdAt" ASC`)
  ).rows;
  if (missingSlugs.length > 0) {
    const existingRows = (await client.query(`SELECT "organizationId", "slug" FROM "Party" WHERE "slug" IS NOT NULL`)).rows;
    const used = new Set(existingRows.map((r) => `${r.organizationId}:${r.slug}`));
    const makeBase = (name, code) => {
      const cleaned = String(name || '')
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60);
      return cleaned || String(code || 'party').toLowerCase().replace(/[^a-z0-9]+/g, '-');
    };
    for (const row of missingSlugs) {
      const base = makeBase(row.name, row.code);
      let candidate = base;
      let n = 2;
      while (used.has(`${row.organizationId}:${candidate}`)) {
        candidate = `${base}-${n++}`;
      }
      used.add(`${row.organizationId}:${candidate}`);
      await client.query(`UPDATE "Party" SET "slug" = $1 WHERE "id" = $2`, [candidate, row.id]);
    }
    console.log(`✓ Backfilled slugs for ${missingSlugs.length} party record(s)`);
  }

  await client.query(`
    CREATE TABLE IF NOT EXISTS "PartySequence" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL UNIQUE REFERENCES "Organization"("id") ON DELETE CASCADE,
      "lastNumber" INTEGER NOT NULL DEFAULT 0,
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  console.log('✓ Masters (ProductCategory, Unit, Product, Party) ready');

  // ============================================================
  // 3. FINANCIAL ACCOUNTS, TRANSACTIONS, TRANSFERS, RECONCILIATIONS
  // ============================================================
  await client.query(`
    CREATE TABLE IF NOT EXISTS "FinancialAccount" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "name" TEXT NOT NULL,
      "type" "AccountType" NOT NULL DEFAULT 'CASH',
      "provider" TEXT,
      "numberRef" TEXT,
      "openingPaisa" BIGINT NOT NULL DEFAULT 0,
      "isActive" BOOLEAN NOT NULL DEFAULT true,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE ("organizationId", "name")
    );
    CREATE INDEX IF NOT EXISTS "FinancialAccount_organizationId_idx" ON "FinancialAccount"("organizationId");
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "AccountTransaction" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "accountId" TEXT NOT NULL REFERENCES "FinancialAccount"("id") ON DELETE CASCADE,
      "txnDate" DATE NOT NULL,
      "type" "AccountTxnType" NOT NULL,
      "amountPaisa" BIGINT NOT NULL,
      "direction" INTEGER NOT NULL DEFAULT 1,
      "referenceType" TEXT,
      "referenceId" TEXT,
      "description" TEXT,
      "idempotencyKey" TEXT UNIQUE,
      "createdById" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS "AccountTransaction_org_acc_date_idx" ON "AccountTransaction"("organizationId", "accountId", "txnDate");
    CREATE INDEX IF NOT EXISTS "AccountTransaction_ref_idx" ON "AccountTransaction"("referenceType", "referenceId");
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "AccountTransfer" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "fromAccountId" TEXT NOT NULL REFERENCES "FinancialAccount"("id") ON DELETE RESTRICT,
      "toAccountId" TEXT NOT NULL REFERENCES "FinancialAccount"("id") ON DELETE RESTRICT,
      "transferDate" DATE NOT NULL,
      "amountPaisa" BIGINT NOT NULL,
      "notes" TEXT,
      "createdById" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS "AccountTransfer_org_date_idx" ON "AccountTransfer"("organizationId", "transferDate");
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "BankReconciliation" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "accountId" TEXT NOT NULL REFERENCES "FinancialAccount"("id") ON DELETE CASCADE,
      "reconDate" DATE NOT NULL,
      "systemPaisa" BIGINT NOT NULL,
      "statementPaisa" BIGINT NOT NULL,
      "variancePaisa" BIGINT NOT NULL,
      "notes" TEXT,
      "createdById" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  console.log('✓ Financial accounts & ledger tables ready');

  // ============================================================
  // 4. PURCHASES, SALES, RETURNS & PAYMENTS
  // ============================================================
  await client.query(`
    CREATE TABLE IF NOT EXISTS "Purchase" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "supplierId" TEXT NOT NULL REFERENCES "Party"("id") ON DELETE RESTRICT,
      "purchaseDate" DATE NOT NULL,
      "refNumber" TEXT,
      "status" "DocStatus" NOT NULL DEFAULT 'FINAL',
      "subtotalPaisa" BIGINT NOT NULL DEFAULT 0,
      "transportPaisa" BIGINT NOT NULL DEFAULT 0,
      "otherCostPaisa" BIGINT NOT NULL DEFAULT 0,
      "discountPaisa" BIGINT NOT NULL DEFAULT 0,
      "returnPaisa" BIGINT NOT NULL DEFAULT 0,
      "totalPaisa" BIGINT NOT NULL DEFAULT 0,
      "paidPaisa" BIGINT NOT NULL DEFAULT 0,
      "duePaisa" BIGINT NOT NULL DEFAULT 0,
      "truckNumber" TEXT,
      "slipNumber" TEXT,
      "grossKg" DECIMAL(18,3),
      "tareKg" DECIMAL(18,3),
      "netKg" DECIMAL(18,3),
      "moisturePct" DECIMAL(5,2),
      "qualityNotes" TEXT,
      "notes" TEXT,
      "paymentMethod" TEXT,
      "accountId" TEXT,
      "idempotencyKey" TEXT UNIQUE,
      "createdById" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    ALTER TABLE "Purchase" ADD COLUMN IF NOT EXISTS "discountPaisa" BIGINT NOT NULL DEFAULT 0;
    ALTER TABLE "Purchase" ADD COLUMN IF NOT EXISTS "returnPaisa" BIGINT NOT NULL DEFAULT 0;
    CREATE INDEX IF NOT EXISTS "Purchase_org_date_idx" ON "Purchase"("organizationId", "purchaseDate");
    CREATE INDEX IF NOT EXISTS "Purchase_supplierId_idx" ON "Purchase"("supplierId");
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "PurchaseItem" (
      "id" TEXT PRIMARY KEY,
      "purchaseId" TEXT NOT NULL REFERENCES "Purchase"("id") ON DELETE CASCADE,
      "productId" TEXT NOT NULL REFERENCES "Product"("id") ON DELETE RESTRICT,
      "qty" DECIMAL(18,3) NOT NULL,
      "unitCode" TEXT NOT NULL DEFAULT 'kg',
      "baseKg" DECIMAL(18,3) NOT NULL,
      "ratePerKgPaisa" BIGINT NOT NULL DEFAULT 0,
      "lineTotalPaisa" BIGINT NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS "PurchaseItem_purchaseId_idx" ON "PurchaseItem"("purchaseId");
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "Sale" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "customerId" TEXT NOT NULL REFERENCES "Party"("id") ON DELETE RESTRICT,
      "invoiceNo" TEXT NOT NULL,
      "invoiceDate" DATE NOT NULL,
      "status" "DocStatus" NOT NULL DEFAULT 'FINAL',
      "subtotalPaisa" BIGINT NOT NULL DEFAULT 0,
      "discountPaisa" BIGINT NOT NULL DEFAULT 0,
      "totalPaisa" BIGINT NOT NULL DEFAULT 0,
      "paidPaisa" BIGINT NOT NULL DEFAULT 0,
      "duePaisa" BIGINT NOT NULL DEFAULT 0,
      "cogsPaisa" BIGINT NOT NULL DEFAULT 0,
      "paymentMethod" TEXT,
      "accountId" TEXT,
      "notes" TEXT,
      "idempotencyKey" TEXT UNIQUE,
      "createdById" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE ("organizationId", "invoiceNo")
    );
    CREATE INDEX IF NOT EXISTS "Sale_org_date_idx" ON "Sale"("organizationId", "invoiceDate");
    CREATE INDEX IF NOT EXISTS "Sale_customerId_idx" ON "Sale"("customerId");
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "SaleItem" (
      "id" TEXT PRIMARY KEY,
      "saleId" TEXT NOT NULL REFERENCES "Sale"("id") ON DELETE CASCADE,
      "productId" TEXT NOT NULL REFERENCES "Product"("id") ON DELETE RESTRICT,
      "qty" DECIMAL(18,3) NOT NULL,
      "unitCode" TEXT NOT NULL DEFAULT 'kg',
      "baseKg" DECIMAL(18,3) NOT NULL,
      "ratePerKgPaisa" BIGINT NOT NULL DEFAULT 0,
      "discountPaisa" BIGINT NOT NULL DEFAULT 0,
      "lineTotalPaisa" BIGINT NOT NULL DEFAULT 0,
      "unitCostPaisa" BIGINT NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS "SaleItem_saleId_idx" ON "SaleItem"("saleId");
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "InvoiceSequence" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "year" INTEGER NOT NULL,
      "lastNumber" INTEGER NOT NULL DEFAULT 0,
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE ("organizationId", "year")
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "SalesReturn" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "customerId" TEXT REFERENCES "Party"("id") ON DELETE SET NULL,
      "saleId" TEXT REFERENCES "Sale"("id") ON DELETE SET NULL,
      "returnDate" DATE NOT NULL,
      "amountPaisa" BIGINT NOT NULL DEFAULT 0,
      "reason" TEXT,
      "idempotencyKey" TEXT UNIQUE,
      "createdById" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS "SalesReturn_org_date_idx" ON "SalesReturn"("organizationId", "returnDate");
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "SalesReturnItem" (
      "id" TEXT PRIMARY KEY,
      "salesReturnId" TEXT NOT NULL REFERENCES "SalesReturn"("id") ON DELETE CASCADE,
      "productId" TEXT NOT NULL REFERENCES "Product"("id") ON DELETE RESTRICT,
      "baseKg" DECIMAL(18,3) NOT NULL,
      "valuePaisa" BIGINT NOT NULL DEFAULT 0,
      "unitCostPaisa" BIGINT NOT NULL DEFAULT 0
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "Payment" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "partyId" TEXT NOT NULL REFERENCES "Party"("id") ON DELETE RESTRICT,
      "payDate" DATE NOT NULL,
      "direction" TEXT NOT NULL DEFAULT 'RECEIPT',
      "amountPaisa" BIGINT NOT NULL,
      "method" TEXT NOT NULL DEFAULT 'Cash',
      "accountId" TEXT,
      "reference" TEXT,
      "notes" TEXT,
      "idempotencyKey" TEXT UNIQUE,
      "createdById" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS "Payment_org_date_idx" ON "Payment"("organizationId", "payDate");
    CREATE INDEX IF NOT EXISTS "Payment_partyId_idx" ON "Payment"("partyId");
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "PaymentAllocation" (
      "id" TEXT PRIMARY KEY,
      "paymentId" TEXT NOT NULL REFERENCES "Payment"("id") ON DELETE CASCADE,
      "saleId" TEXT REFERENCES "Sale"("id") ON DELETE SET NULL,
      "purchaseId" TEXT REFERENCES "Purchase"("id") ON DELETE SET NULL,
      "amountPaisa" BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS "PaymentAllocation_paymentId_idx" ON "PaymentAllocation"("paymentId");
  `);
  console.log('✓ Purchases, Sales, Returns & Payments tables ready');

  // ============================================================
  // 5. INVENTORY, STOCK TAKES & PRODUCTION MILLING
  // ============================================================
  await client.query(`
    CREATE TABLE IF NOT EXISTS "InventoryMovement" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "productId" TEXT NOT NULL REFERENCES "Product"("id") ON DELETE RESTRICT,
      "moveDate" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "type" "MovementType" NOT NULL,
      "qtyBaseKg" DECIMAL(18,3) NOT NULL,
      "unitCostPaisa" BIGINT NOT NULL DEFAULT 0,
      "totalCostPaisa" BIGINT NOT NULL DEFAULT 0,
      "referenceType" TEXT,
      "referenceId" TEXT,
      "createdById" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS "InventoryMovement_org_prod_date_idx" ON "InventoryMovement"("organizationId", "productId", "moveDate");
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "InventoryBalance" (
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "productId" TEXT NOT NULL REFERENCES "Product"("id") ON DELETE CASCADE,
      "qtyBaseKg" DECIMAL(18,3) NOT NULL DEFAULT 0,
      "valuePaisa" BIGINT NOT NULL DEFAULT 0,
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY ("organizationId", "productId")
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "StockTake" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "takeDate" DATE NOT NULL,
      "status" "CorrectionStatus" NOT NULL DEFAULT 'PENDING',
      "reason" TEXT,
      "notes" TEXT,
      "createdById" TEXT,
      "approvedById" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "StockTakeItem" (
      "id" TEXT PRIMARY KEY,
      "stockTakeId" TEXT NOT NULL REFERENCES "StockTake"("id") ON DELETE CASCADE,
      "productId" TEXT NOT NULL REFERENCES "Product"("id") ON DELETE RESTRICT,
      "expectedKg" DECIMAL(18,3) NOT NULL,
      "physicalKg" DECIMAL(18,3) NOT NULL,
      "varianceKg" DECIMAL(18,3) NOT NULL,
      "variancePct" DECIMAL(8,3) NOT NULL,
      "unitCostPaisa" BIGINT NOT NULL DEFAULT 0,
      "variancePaisa" BIGINT NOT NULL DEFAULT 0
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "ProductionBatch" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "batchNo" TEXT NOT NULL,
      "batchDate" DATE NOT NULL,
      "shift" TEXT,
      "wheatKg" DECIMAL(18,3) NOT NULL,
      "wheatCostPaisa" BIGINT NOT NULL DEFAULT 0,
      "directCostPaisa" BIGINT NOT NULL DEFAULT 0,
      "totalOutputKg" DECIMAL(18,3) NOT NULL DEFAULT 0,
      "wastageKg" DECIMAL(18,3) NOT NULL DEFAULT 0,
      "extractionPct" DECIMAL(6,3) NOT NULL DEFAULT 0,
      "notes" TEXT,
      "qualityNotes" TEXT,
      "status" "DocStatus" NOT NULL DEFAULT 'FINAL',
      "idempotencyKey" TEXT UNIQUE,
      "createdById" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE ("organizationId", "batchNo")
    );
    ALTER TABLE "ProductionBatch" ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
    CREATE INDEX IF NOT EXISTS "ProductionBatch_org_date_idx" ON "ProductionBatch"("organizationId", "batchDate");
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "ProductionOutput" (
      "id" TEXT PRIMARY KEY,
      "batchId" TEXT NOT NULL REFERENCES "ProductionBatch"("id") ON DELETE CASCADE,
      "productId" TEXT NOT NULL REFERENCES "Product"("id") ON DELETE RESTRICT,
      "qtyKg" DECIMAL(18,3) NOT NULL,
      "unitCostPaisa" BIGINT NOT NULL DEFAULT 0,
      "totalCostPaisa" BIGINT NOT NULL DEFAULT 0
    );
  `);
  console.log('✓ Inventory, StockTake & Production tables ready');

  // ============================================================
  // 6. SALARIES, EXPENSES, GOVERNANCE, INVESTORS & SETTINGS
  // ============================================================
  await client.query(`
    CREATE TABLE IF NOT EXISTS "Salary" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "name" TEXT NOT NULL,
      "designation" TEXT NOT NULL,
      "phone" TEXT,
      "monthlySalaryPaisa" BIGINT NOT NULL,
      "isActive" BOOLEAN NOT NULL DEFAULT true,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE ("organizationId", "name")
    );
    ALTER TABLE "Salary" ADD COLUMN IF NOT EXISTS "phone" TEXT;
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "SalaryPayment" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "salaryId" TEXT NOT NULL REFERENCES "Salary"("id") ON DELETE CASCADE,
      "periodYear" INTEGER NOT NULL,
      "periodMonth" INTEGER NOT NULL,
      "duePaisa" BIGINT NOT NULL,
      "paidPaisa" BIGINT NOT NULL,
      "payDate" DATE NOT NULL,
      "method" TEXT NOT NULL DEFAULT 'Cash',
      "accountId" TEXT REFERENCES "FinancialAccount"("id") ON DELETE SET NULL,
      "expenseId" TEXT,
      "reference" TEXT,
      "notes" TEXT,
      "createdById" TEXT REFERENCES "User"("id") ON DELETE SET NULL,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS "SalaryPayment_org_period_idx" ON "SalaryPayment" ("organizationId", "periodYear", "periodMonth");
    CREATE INDEX IF NOT EXISTS "SalaryPayment_salary_period_idx" ON "SalaryPayment" ("salaryId", "periodYear", "periodMonth");
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "ExpenseCategory" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "name" TEXT NOT NULL,
      "nameBn" TEXT,
      "code" TEXT,
      "pnlGroup" "PnlGroup" NOT NULL DEFAULT 'ADMIN',
      "direction" TEXT NOT NULL DEFAULT 'EXPENSE',
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE ("organizationId", "name")
    );
    ALTER TABLE "ExpenseCategory" ADD COLUMN IF NOT EXISTS "code" TEXT;
    ALTER TABLE "ExpenseCategory" ADD COLUMN IF NOT EXISTS "pnlGroup" "PnlGroup" NOT NULL DEFAULT 'ADMIN';
    ALTER TABLE "ExpenseCategory" ADD COLUMN IF NOT EXISTS "direction" TEXT NOT NULL DEFAULT 'EXPENSE';
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "Expense" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "expenseDate" DATE NOT NULL,
      "categoryId" TEXT NOT NULL REFERENCES "ExpenseCategory"("id") ON DELETE RESTRICT,
      "description" TEXT NOT NULL,
      "amountPaisa" BIGINT NOT NULL,
      "method" TEXT NOT NULL DEFAULT 'Cash',
      "accountId" TEXT,
      "vendor" TEXT,
      "reference" TEXT,
      "notes" TEXT,
      "idempotencyKey" TEXT UNIQUE,
      "createdById" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS "Expense_org_date_idx" ON "Expense"("organizationId", "expenseDate");
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "DailyClosing" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "businessDate" DATE NOT NULL,
      "status" "ClosingStatus" NOT NULL DEFAULT 'SUBMITTED',
      "openingCashPaisa" BIGINT NOT NULL DEFAULT 0,
      "expectedCashPaisa" BIGINT NOT NULL DEFAULT 0,
      "actualCashPaisa" BIGINT NOT NULL DEFAULT 0,
      "variancePaisa" BIGINT NOT NULL DEFAULT 0,
      "summaryJson" TEXT NOT NULL DEFAULT '{}',
      "notes" TEXT,
      "submittedById" TEXT,
      "approvedById" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE ("organizationId", "businessDate")
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "CorrectionRequest" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "entityType" TEXT NOT NULL,
      "entityId" TEXT NOT NULL,
      "requestedById" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT,
      "requestDate" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "reason" TEXT NOT NULL,
      "currentJson" TEXT NOT NULL DEFAULT '{}',
      "proposedJson" TEXT NOT NULL DEFAULT '{}',
      "reviewerId" TEXT REFERENCES "User"("id") ON DELETE SET NULL,
      "reviewedAt" TIMESTAMP(3),
      "reviewerNotes" TEXT,
      "status" "CorrectionStatus" NOT NULL DEFAULT 'PENDING'
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "AuditLog" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT REFERENCES "Organization"("id") ON DELETE CASCADE,
      "actorId" TEXT REFERENCES "User"("id") ON DELETE SET NULL,
      "actorRole" TEXT,
      "action" TEXT NOT NULL,
      "entityType" TEXT,
      "entityId" TEXT,
      "oldJson" TEXT,
      "newJson" TEXT,
      "reason" TEXT,
      "ip" TEXT,
      "userAgent" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS "AuditLog_org_date_idx" ON "AuditLog"("organizationId", "createdAt");
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "Investor" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "linkedUserId" TEXT REFERENCES "User"("id") ON DELETE SET NULL,
      "name" TEXT NOT NULL,
      "phone" TEXT,
      "address" TEXT,
      "type" TEXT NOT NULL DEFAULT 'INVESTOR',
      "status" TEXT NOT NULL DEFAULT 'ACTIVE',
      "notes" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    ALTER TABLE "Investor" ADD COLUMN IF NOT EXISTS "type" TEXT NOT NULL DEFAULT 'INVESTOR';
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "InvestorCapitalTransaction" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "investorId" TEXT NOT NULL REFERENCES "Investor"("id") ON DELETE CASCADE,
      "txnDate" DATE NOT NULL,
      "type" "CapitalTxnType" NOT NULL,
      "amountPaisa" BIGINT NOT NULL,
      "notes" TEXT,
      "createdById" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "InvestorPayoutAgreement" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "investorId" TEXT NOT NULL REFERENCES "Investor"("id") ON DELETE CASCADE,
      "monthlyPaisa" BIGINT NOT NULL,
      "effectiveFrom" DATE NOT NULL,
      "effectiveTo" DATE,
      "reason" TEXT,
      "createdById" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "InvestorPayout" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "investorId" TEXT NOT NULL REFERENCES "Investor"("id") ON DELETE CASCADE,
      "periodMonth" INTEGER NOT NULL,
      "periodYear" INTEGER NOT NULL,
      "duePaisa" BIGINT NOT NULL DEFAULT 0,
      "paidPaisa" BIGINT NOT NULL DEFAULT 0,
      "payDate" DATE,
      "method" TEXT,
      "accountId" TEXT,
      "reference" TEXT,
      "notes" TEXT,
      "status" "PayoutStatus" NOT NULL DEFAULT 'DUE',
      "idempotencyKey" TEXT UNIQUE,
      "createdById" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE ("organizationId", "investorId", "periodYear", "periodMonth")
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "Alert" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "type" TEXT NOT NULL,
      "severity" "AlertSeverity" NOT NULL DEFAULT 'INFO',
      "title" TEXT NOT NULL,
      "message" TEXT NOT NULL,
      "entityType" TEXT,
      "entityId" TEXT,
      "status" "AlertStatus" NOT NULL DEFAULT 'OPEN',
      "acknowledgedById" TEXT REFERENCES "User"("id") ON DELETE SET NULL,
      "acknowledgedAt" TIMESTAMP(3),
      "resolution" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "Notification" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "userId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE,
      "title" TEXT NOT NULL,
      "body" TEXT,
      "isRead" BOOLEAN NOT NULL DEFAULT false,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "Attachment" (
      "id" TEXT PRIMARY KEY,
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "ownerType" TEXT NOT NULL,
      "ownerId" TEXT NOT NULL,
      "fileName" TEXT NOT NULL,
      "mimeType" TEXT NOT NULL,
      "sizeBytes" INTEGER NOT NULL,
      "storageKey" TEXT NOT NULL,
      "createdById" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS "AppSetting" (
      "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE,
      "key" TEXT NOT NULL,
      "value" TEXT NOT NULL,
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY ("organizationId", "key")
    );
  `);
  console.log('✓ Governance, Expenses, Investors & Settings tables ready');

  // ============================================================
  // 7. COMPATIBILITY FIX FOR PRE-EXISTING PRISMA TABLES
  //    Prisma creates NOT NULL "updatedAt" columns without a SQL DEFAULT.
  //    Ensure every "updatedAt" column defaults to CURRENT_TIMESTAMP.
  // ============================================================
  await client.query(`
    DO $$
    DECLARE
      rec RECORD;
    BEGIN
      FOR rec IN
        SELECT table_name
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND column_name = 'updatedAt'
          AND column_default IS NULL
      LOOP
        EXECUTE format(
          'ALTER TABLE %I ALTER COLUMN "updatedAt" SET DEFAULT CURRENT_TIMESTAMP',
          rec.table_name
        );
      END LOOP;
    END $$;
  `);
  console.log('✓ Timestamp defaults verified across all tables');
});

