/**
 * Database Reset Script - MillBooks
 *
 * Drops all MillBooks tables so `npm run db:migrate && npm run db:seed` can recreate a fresh schema.
 * ⚠ Destructive: all data is permanently deleted.
 *
 * Run with: npm run db:reset
 */

const { runInTransaction } = require('./db');

const TABLES = [
  '"Notification"', '"Alert"', '"Attachment"', '"AuditLog"', '"CorrectionRequest"',
  '"DailyClosing"', '"InvestorPayout"', '"InvestorPayoutAgreement"', '"InvestorCapitalTransaction"',
  '"Investor"', '"SalaryPayment"', '"Expense"', '"ExpenseCategory"', '"Salary"', '"ProductionOutput"', '"ProductionBatch"',
  '"StockTakeItem"', '"StockTake"', '"InventoryBalance"', '"InventoryMovement"',
  '"PaymentAllocation"', '"Payment"', '"SalesReturnItem"', '"SalesReturn"',
  '"SaleItem"', '"Sale"', '"InvoiceSequence"', '"PurchaseItem"', '"Purchase"',
  '"BankReconciliation"', '"AccountTransfer"', '"AccountTransaction"', '"FinancialAccount"',
  '"PartySequence"', '"Party"', '"Product"', '"UnitConversion"', '"Unit"', '"ProductCategory"',
  '"AppSetting"', '"Membership"', '"CustomRole"', '"User"', '"Organization"',
];

runInTransaction('Reset', async (client) => {
  for (const t of TABLES) {
    await client.query(`DROP TABLE IF EXISTS ${t} CASCADE;`);
  }
  console.log(`✓ Dropped ${TABLES.length} tables`);
  console.log('\nNow run: npm run db:migrate && npm run db:seed');
});

