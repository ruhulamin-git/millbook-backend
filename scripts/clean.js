/**
 * Database Clean Script - MillBooks
 *
 * Truncates all application tables.
 * Run with: npm run db:clean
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

runInTransaction('Clean', async (client) => {
  await client.query(`TRUNCATE TABLE ${TABLES.join(', ')} RESTART IDENTITY CASCADE;`);
  console.log(`✓ Truncated ${TABLES.length} tables`);
});

