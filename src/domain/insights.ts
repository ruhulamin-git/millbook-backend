import { formatBDTCompact } from "./money";

/* ============================================================
   /lib/insights — pure, framework-free business intelligence.
   Every function returns structured data PLUS a plain-language
   sentence in English and Bangla.
   ============================================================ */

export type Health = "Healthy" | "Watch" | "At Risk";
export type Severity = "critical" | "warning" | "info";

const BN_DIGITS = ["০", "১", "২", "৩", "৪", "৫", "৬", "৭", "৮", "৯"];
export function toBnDigits(input: string): string {
  return input.replace(/[0-9]/g, (d) => BN_DIGITS[Number(d)]);
}

/** "4.2 lakh" / "৪.২ লাখ" */
export function moneyCompactEn(paisa: number): string {
  return `৳${formatBDTCompact(paisa, 1)}`;
}
export function moneyCompactBn(paisa: number): string {
  const taka = Math.abs(paisa) / 100;
  const sign = paisa < 0 ? "-" : "";
  if (taka >= 1e7) return `${sign}৳${toBnDigits((taka / 1e7).toFixed(1))} কোটি`;
  if (taka >= 1e5) return `${sign}৳${toBnDigits((taka / 1e5).toFixed(1))} লাখ`;
  if (taka >= 1e3) return `${sign}৳${toBnDigits((taka / 1e3).toFixed(0))} হাজার`;
  return `${sign}৳${toBnDigits(taka.toFixed(0))}`;
}

/* ---------------- Stock days ---------------- */
export function computeStockDays(stockKg: number, dailyUsageKg: number): number {
  if (dailyUsageKg <= 0) return stockKg > 0 ? Number.POSITIVE_INFINITY : 0;
  return Math.max(0, Math.floor(stockKg / dailyUsageKg));
}
export type StockBand = "healthy" | "watch" | "risk";
export function stockBand(days: number): StockBand {
  if (days >= 14) return "healthy";
  if (days >= 5) return "watch";
  return "risk";
}

/* ---------------- Investor coverage ---------------- */
export interface CoverageResult {
  ratio: number;
  status: Health;
  sentenceEn: string;
  sentenceBn: string;
}
export function computeInvestorCoverage(netPaisa: number, requiredPayoutPaisa: number): CoverageResult {
  if (requiredPayoutPaisa <= 0) {
    return {
      ratio: Number.POSITIVE_INFINITY,
      status: "Healthy",
      sentenceEn: "There are no fixed investor payouts due this month, so profit is fully retained.",
      sentenceBn: "এই মাসে কোনো নির্দিষ্ট বিনিয়োগকারী পেআউট নেই, তাই মুনাফা সম্পূর্ণ সংরক্ষিত।",
    };
  }
  const ratio = netPaisa / requiredPayoutPaisa;
  const status: Health = ratio >= 1.2 ? "Healthy" : ratio >= 1.0 ? "Watch" : "At Risk";
  const pct = Math.round(ratio * 100);
  const sentenceEn =
    ratio >= 1.2
      ? `Profit covers fixed investor payouts ${ratio.toFixed(2)}× (${pct}%) — a safe buffer.`
      : ratio >= 1.0
        ? `Profit covers payouts ${ratio.toFixed(2)}× with only a thin margin.`
        : `Profit covers only ${pct}% of required payouts — the shortfall must come from reserves or other cash.`;
  const sentenceBn =
    ratio >= 1.2
      ? `মুনাফা নির্দিষ্ট বিনিয়োগকারী পেআউটের ${toBnDigits(ratio.toFixed(2))} গুণ (${toBnDigits(String(pct))}%) কভার করে — নিরাপদ।`
      : ratio >= 1.0
        ? `মুনাফা পেআউটের ${toBnDigits(ratio.toFixed(2))} গুণ কভার করে, তবে মার্জিন কম।`
        : `মুনাফা প্রয়োজনীয় পেআউটের মাত্র ${toBnDigits(String(pct))}% কভার করে — ঘাটতি রিজার্ভ বা অন্য উৎস থেকে মেটাতে হবে।`;
  return { ratio, status, sentenceEn, sentenceBn };
}

/* ---------------- Verdict ---------------- */
export interface VerdictInput {
  netPaisa: number;
  prevNetPaisa?: number;
  coverage: CoverageResult;
  overdueCustomerCount: number;
  criticalAlerts: number;
}
export interface Verdict {
  status: Health;
  trendPct: number;
  sentenceEn: string;
  sentenceBn: string;
}
export function computeVerdict(input: VerdictInput): Verdict {
  const { netPaisa, prevNetPaisa = 0, coverage, overdueCustomerCount, criticalAlerts } = input;
  let status: Health = "Healthy";
  if (netPaisa <= 0 || criticalAlerts > 0 || (Number.isFinite(coverage.ratio) && coverage.ratio < 1.0)) status = "At Risk";
  else if (overdueCustomerCount > 0 || coverage.ratio < 1.2) status = "Watch";

  const trendPct = prevNetPaisa !== 0 ? ((netPaisa - prevNetPaisa) / Math.abs(prevNetPaisa)) * 100 : 0;

  const profitEn = moneyCompactEn(netPaisa);
  const profitBn = moneyCompactBn(netPaisa);
  const covEn = Number.isFinite(coverage.ratio) ? `${coverage.ratio.toFixed(2)}×` : "no";
  const covBn = Number.isFinite(coverage.ratio) ? `${toBnDigits(coverage.ratio.toFixed(2))} গুণ` : "কোনো";

  const lateEn = overdueCustomerCount === 1 ? "1 customer is late paying." : `${overdueCustomerCount} customers are late paying.`;
  const lateBn = overdueCustomerCount === 1 ? "১ জন গ্রাহক দেরিতে পেমেন্ট করছেন।" : `${toBnDigits(String(overdueCustomerCount))} জন গ্রাহক দেরিতে পেমেন্ট করছেন।`;

  const sentenceEn = `You earned ${profitEn} profit this month. That covers investor payouts ${covEn}. ${overdueCustomerCount > 0 ? lateEn : "No customer is late."}`;
  const sentenceBn = `এই মাসে আপনার মুনাফা ${profitBn}। এটি বিনিয়োগকারী পেআউট ${covBn} কভার করে। ${overdueCustomerCount > 0 ? lateBn : "কোনো গ্রাহক দেরিতে নেই।"}`;

  return { status, trendPct, sentenceEn, sentenceBn };
}

/* ---------------- Actions ---------------- */
export interface ActionItem {
  id: string;
  priority: number;
  severity: Severity;
  icon: string;
  titleEn: string;
  titleBn: string;
  detailEn: string;
  detailBn: string;
  actions: { labelEn: string; labelBn: string; href: string }[];
}
export interface ActionInput {
  overdueCustomers: { name: string; amountPaisa: number; days: number }[];
  stock: { product: string; kg: number; dailyUsageKg: number }[];
  lastExtractionPct?: number;
  extractionMin?: number;
  extractionMax?: number;
  closingSubmittedToday: boolean;
  upcomingPayout?: { investor: string; amountPaisa: number; dueInDays: number };
  criticalAlerts: number;
  unpaidPurchases?: { count: number; amountPaisa: number };
  lowStock?: { product: string; kg: number; minKg: number }[];
}
export function generateActions(input: ActionInput): ActionItem[] {
  const out: ActionItem[] = [];

  for (const c of input.overdueCustomers.slice(0, 3)) {
    out.push({
      id: `collect-${c.name}`,
      priority: 90 + Math.min(c.days, 60),
      severity: c.days > 30 ? "critical" : "warning",
      icon: "collect",
      titleEn: `Collect ${moneyCompactEn(c.amountPaisa)} from ${c.name} (${c.days} days late)`,
      titleBn: `${c.name} থেকে ${moneyCompactBn(c.amountPaisa)} আদায় করুন (${toBnDigits(String(c.days))} দিন বিলম্ব)`,
      detailEn: "Send a reminder or record a payment to bring the balance down.",
      detailBn: "ব্যালেন্স কমাতে রিমাইন্ডার পাঠান বা পেমেন্ট রেকর্ড করুন।",
      actions: [
        { labelEn: "Send reminder", labelBn: "রিমাইন্ডার", href: `/parties` },
        { labelEn: "Record payment", labelBn: "পেমেন্ট", href: "/payments" },
      ],
    });
  }

  const wheat = input.stock.find((s) => /wheat|gam/i.test(s.product));
  if (wheat) {
    const days = computeStockDays(wheat.kg, wheat.dailyUsageKg);
    if (Number.isFinite(days) && days < 14) {
      out.push({
        id: "wheat-low",
        priority: days < 5 ? 88 : 55,
        severity: days < 5 ? "critical" : "warning",
        icon: "purchase",
        titleEn: `Wheat stock covers only ${days} days`,
        titleBn: `গমের মজুদ মাত্র ${toBnDigits(String(days))} দিনের`,
        detailEn: "Raise a purchase order before the mill runs dry.",
        detailBn: "মিল বন্ধ হওয়ার আগে ক্রয় আদেশ দিন।",
        actions: [{ labelEn: "Create purchase", labelBn: "ক্রয় করুন", href: "/purchases/new" }],
      });
    }
  }

  if (input.lastExtractionPct !== undefined && input.extractionMin !== undefined && input.extractionMax !== undefined) {
    const pct = input.lastExtractionPct;
    if (pct < input.extractionMin || pct > input.extractionMax) {
      const normal = Math.round((input.extractionMin + input.extractionMax) / 2);
      out.push({
        id: "extraction",
        priority: 72,
        severity: pct < input.extractionMin ? "warning" : "info",
        icon: "factory",
        titleEn: `Extraction rate dropped to ${pct}% (normal ~${normal}%)`,
        titleBn: `এক্সট্রাকশন ${toBnDigits(String(pct))}%-এ নেমেছে (স্বাভাবিক ~${toBnDigits(String(normal))}%)`,
        detailEn: "Review the last batch for machine setup or wheat quality.",
        detailBn: "মেশিন সেটআপ ও গমের গুণমান পরীক্ষা করুন।",
        actions: [{ labelEn: "Review batch", labelBn: "ব্যাচ দেখুন", href: "/production" }],
      });
    }
  }

  if (!input.closingSubmittedToday) {
    out.push({
      id: "closing",
      priority: 64,
      severity: "warning",
      icon: "closing",
      titleEn: "Day closing not submitted by the manager",
      titleBn: "ম্যানেজার আজকের দৈনিক ক্লোজিং জমা দেননি",
      detailEn: "Submit the day close to lock the business date.",
      detailBn: "ব্যবসার তারিখ লক করতে ক্লোজিং জমা দিন।",
      actions: [{ labelEn: "Submit closing", labelBn: "ক্লোজিং", href: "/closing" }],
    });
  }

  if (input.upcomingPayout && input.upcomingPayout.dueInDays <= 7) {
    const p = input.upcomingPayout;
    out.push({
      id: "payout",
      priority: p.dueInDays <= 3 ? 86 : 60,
      severity: p.dueInDays <= 3 ? "warning" : "info",
      icon: "payout",
      titleEn: `Investor payout of ${moneyCompactEn(p.amountPaisa)} due in ${p.dueInDays} days`,
      titleBn: `বিনিয়োগকারী পেআউট ${moneyCompactBn(p.amountPaisa)} ${toBnDigits(String(p.dueInDays))} দিনে পরিশোধযোগ্য`,
      detailEn: "Mark it paid from the chosen account when due.",
      detailBn: "নির্ধারিত সময়ে নির্দিষ্ট হিসাব থেকে পরিশোধ করুন।",
      actions: [{ labelEn: "Mark paid", labelBn: "পরিশোধ", href: "/investors" }],
    });
  }

  if (input.unpaidPurchases && input.unpaidPurchases.count > 0) {
    out.push({
      id: "unpaid-purchases",
      priority: 68,
      severity: "warning",
      icon: "wallet",
      titleEn: `${input.unpaidPurchases.count} purchase invoice${input.unpaidPurchases.count > 1 ? "s" : ""} unpaid (${moneyCompactEn(input.unpaidPurchases.amountPaisa)})`,
      titleBn: `${toBnDigits(String(input.unpaidPurchases.count))}টি ক্রয় বিল বাকি (${moneyCompactBn(input.unpaidPurchases.amountPaisa)})`,
      detailEn: "Settle supplier dues to keep procurement smooth.",
      detailBn: "সরবরাহকারীর বাকি পরিশোধ করুন।",
      actions: [{ labelEn: "Record payment", labelBn: "পেমেন্ট", href: "/payments" }],
    });
  }

  if (input.lowStock && input.lowStock.length > 0) {
    const names = input.lowStock.slice(0, 3).map((s) => s.product).join(", ");
    out.push({
      id: "low-stock",
      priority: 66,
      severity: input.lowStock.some((s) => s.kg <= s.minKg * 0.5) ? "critical" : "warning",
      icon: "purchase",
      titleEn: `${input.lowStock.length} product${input.lowStock.length > 1 ? "s" : ""} below reorder level`,
      titleBn: `${toBnDigits(String(input.lowStock.length))}টি পণ্য রি-অর্ডার স্তরের নিচে`,
      detailEn: `Low stock: ${names}.`,
      detailBn: `কম মজুদ: ${names}।`,
      actions: [{ labelEn: "Review stock", labelBn: "স্টক", href: "/stock" }],
    });
  }

  if (input.criticalAlerts > 0) {
    out.push({
      id: "alerts",
      priority: 95,
      severity: "critical",
      icon: "alert",
      titleEn: `${input.criticalAlerts} critical alert${input.criticalAlerts > 1 ? "s" : ""} need attention`,
      titleBn: `${toBnDigits(String(input.criticalAlerts))}টি গুরুতর সতর্কতা দেখা প্রয়োজন`,
      detailEn: "Review the anomalies flagged by the rules engine.",
      detailBn: "নিয়ম ইঞ্জিনের চিহ্নিত অসঙ্গতিগুলো দেখুন।",
      actions: [{ labelEn: "Open alerts", labelBn: "সতর্কতা", href: "/alerts" }],
    });
  }

  const rank: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity] || b.priority - a.priority).slice(0, 5);
}

/* ---------------- Money flow (Sankey-ready) ---------------- */
export interface FlowNode { id: string; labelEn: string; labelBn: string }
export interface FlowLink { source: string; target: string; value: number; colorKey: "neutral" | "gold" | "accent" }
export interface MoneyFlow {
  nodes: FlowNode[];
  links: FlowLink[];
  profitPaisa: number;
  sentenceEn: string;
  sentenceBn: string;
}
export function computeMoneyFlow(input: {
  revenue: number;
  wheatCost: number;
  wagesElectricity: number;
  transportOther: number;
  investorPayouts: number;
}): MoneyFlow {
  const { revenue, wheatCost, wagesElectricity, transportOther, investorPayouts } = input;
  const outflows = wheatCost + wagesElectricity + transportOther + investorPayouts;
  const profitPaisa = revenue - outflows;

  const nodes: FlowNode[] = [
    { id: "income", labelEn: "Sales income", labelBn: "বিক্রয় আয়" },
    { id: "wheat", labelEn: "Wheat cost", labelBn: "গম ক্রয়" },
    { id: "wages", labelEn: "Wages & electricity", labelBn: "মজুরি ও বিদ্যুৎ" },
    { id: "transport", labelEn: "Transport & other", labelBn: "পরিবহন ও অন্যান্য" },
    { id: "payouts", labelEn: "Investor payouts", labelBn: "বিনিয়োগকারী পেআউট" },
    { id: "profit", labelEn: "Profit left", labelBn: "অবশিষ্ট মুনাফা" },
  ];
  const links: FlowLink[] = [
    { source: "income", target: "wheat", value: Math.max(0, wheatCost), colorKey: "neutral" },
    { source: "income", target: "wages", value: Math.max(0, wagesElectricity), colorKey: "neutral" },
    { source: "income", target: "transport", value: Math.max(0, transportOther), colorKey: "neutral" },
    { source: "income", target: "payouts", value: Math.max(0, investorPayouts), colorKey: "gold" },
    { source: "income", target: "profit", value: Math.max(0, profitPaisa), colorKey: "accent" },
  ];
  const sentenceEn = `Of ${moneyCompactEn(revenue)} sales income, ${moneyCompactEn(wheatCost)} went to wheat, ${moneyCompactEn(wagesElectricity + transportOther)} to wages, power and transport, and ${moneyCompactEn(investorPayouts)} to investors — leaving ${moneyCompactEn(profitPaisa)} profit.`;
  const sentenceBn = `${moneyCompactBn(revenue)} বিক্রয় আয়ের মধ্যে গমে ${moneyCompactBn(wheatCost)}, মজুরি-বিদ্যুৎ-পরিবহনে ${moneyCompactBn(wagesElectricity + transportOther)} এবং বিনিয়োগকারীদের ${moneyCompactBn(investorPayouts)} গেছে — অবশিষ্ট মুনাফা ${moneyCompactBn(profitPaisa)}।`;
  return { nodes, links, profitPaisa, sentenceEn, sentenceBn };
}
