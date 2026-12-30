import { GoogleGenAI } from "@google/genai";
import { withUserDb } from "./db";
import { compareTwoMonths, getFinancialSnapshot } from "./finance-engine";
import {
  formatINR,
  formatMonthLabel,
  getCurrentMonthKey,
  getMonthDateRange,
  shiftMonthKey,
} from "./format";

export interface GroundedFinancialContext {
  snapshot: Awaited<ReturnType<typeof getFinancialSnapshot>>;
  comparison: Awaited<ReturnType<typeof compareTwoMonths>>;
  incomes: { sourceType: string; title: string; amount: number; receivedDate: string }[];
  recentTransactions: {
    date: string;
    categoryName: string;
    paymentMethod: string;
    amount: number;
    description: string;
  }[];
  foodByChannel: { channel: string; amount: number }[];
  foodByMeal: { meal: string; amount: number }[];
  foodSplit: { essentialTotal: number; discretionaryTotal: number };
  transportByMode: { mode: string; amount: number }[];
  transportMetrics: {
    petrolTotal: number;
    dieselTotal: number;
    maintenanceTotal: number;
    totalDistanceKm: number;
    totalFuelLiters: number;
    costPerKm: number;
  };
  budgets: { categorySlug: string; plannedLimit: number; source: string }[];
  goals: { title: string; target: number; allocated: number }[];
  reservations: { title: string; type: string; amount: number }[];
  reminders: { title: string; amount: number; dueDate: string }[];
  emergencyLedgerSummary: {
    totalDeposits: number;
    totalWithdrawals: number;
    txCount: number;
  };
}

export async function buildGroundedFinancialContext(
  userId: string
): Promise<GroundedFinancialContext> {
  const currMonth = getCurrentMonthKey();
  const prevMonth = shiftMonthKey(currMonth, -1);
  const { startDate, endDate } = getMonthDateRange(currMonth);

  const [snapshot, comparison, extra] = await Promise.all([
    getFinancialSnapshot(userId, currMonth),
    compareTwoMonths(userId, prevMonth, currMonth, true),
    withUserDb(userId, async (client) => {
      const [
        incRes,
        txRes,
        foodChRes,
        foodMealRes,
        foodEssRes,
        trModeRes,
        trMetricRes,
        budgetRes,
        goalsRes,
        resRes,
        remRes,
        emgTxRes,
      ] = await Promise.all([
        client.query(
          `SELECT source_type, title, amount, to_char(received_date, 'YYYY-MM-DD') AS received_date
           FROM public.income_records
           WHERE user_id = $1 AND received_date >= $2::date AND received_date <= $3::date
           ORDER BY received_date DESC, created_at DESC
           LIMIT 15`,
          [userId, startDate, endDate]
        ),
        client.query(
          `SELECT to_char(transaction_date, 'YYYY-MM-DD') AS date,
                  category_name, payment_method, amount, description
           FROM public.transactions
           WHERE user_id = $1 AND transaction_date >= $2::date AND transaction_date <= $3::date
           ORDER BY transaction_date DESC, created_at DESC
           LIMIT 15`,
          [userId, startDate, endDate]
        ),
        client.query(
          `SELECT channel, COALESCE(SUM(amount), 0) AS total
           FROM public.food_expenses
           WHERE user_id = $1 AND expense_date >= $2::date AND expense_date <= $3::date
           GROUP BY channel ORDER BY total DESC`,
          [userId, startDate, endDate]
        ),
        client.query(
          `SELECT meal_type, COALESCE(SUM(amount), 0) AS total
           FROM public.food_expenses
           WHERE user_id = $1 AND expense_date >= $2::date AND expense_date <= $3::date
           GROUP BY meal_type ORDER BY total DESC`,
          [userId, startDate, endDate]
        ),
        client.query(
          `SELECT
             COALESCE(SUM(CASE WHEN is_essential THEN amount ELSE 0 END), 0) AS essential_total,
             COALESCE(SUM(CASE WHEN NOT is_essential THEN amount ELSE 0 END), 0) AS discretionary_total
           FROM public.food_expenses
           WHERE user_id = $1 AND expense_date >= $2::date AND expense_date <= $3::date`,
          [userId, startDate, endDate]
        ),
        client.query(
          `SELECT mode, COALESCE(SUM(amount), 0) AS total
           FROM public.transport_expenses
           WHERE user_id = $1 AND expense_date >= $2::date AND expense_date <= $3::date
           GROUP BY mode ORDER BY total DESC`,
          [userId, startDate, endDate]
        ),
        client.query(
          `SELECT
             COALESCE(SUM(CASE WHEN expense_subtype = 'petrol' THEN amount ELSE 0 END), 0) AS petrol_total,
             COALESCE(SUM(CASE WHEN expense_subtype = 'diesel' THEN amount ELSE 0 END), 0) AS diesel_total,
             COALESCE(SUM(CASE WHEN expense_subtype = 'maintenance' THEN amount ELSE 0 END), 0) AS maintenance_total,
             COALESCE(SUM(COALESCE(distance_km, 0)), 0) AS total_km,
             COALESCE(SUM(COALESCE(fuel_liters, 0)), 0) AS total_liters,
             COALESCE(SUM(amount), 0) AS total_amount
           FROM public.transport_expenses
           WHERE user_id = $1 AND expense_date >= $2::date AND expense_date <= $3::date`,
          [userId, startDate, endDate]
        ),
        client.query(
          `SELECT category_slug, planned_limit, source
           FROM public.monthly_budgets
           WHERE user_id = $1 AND month_key = $2
           ORDER BY category_slug ASC`,
          [userId, currMonth]
        ),
        client.query(
          `SELECT title, target_amount, allocated_amount
           FROM public.savings_goals WHERE user_id = $1`,
          [userId]
        ),
        client.query(
          `SELECT title, reservation_type, amount
           FROM public.financial_reservations
           WHERE user_id = $1 AND is_active = true`,
          [userId]
        ),
        client.query(
          `SELECT title, amount, to_char(due_date, 'YYYY-MM-DD') AS due_date
           FROM public.payment_reminders
           WHERE user_id = $1 AND status IN ('upcoming', 'overdue')
           ORDER BY due_date ASC`,
          [userId]
        ),
        client.query(
          `SELECT
             COALESCE(SUM(CASE WHEN tx_type = 'deposit' THEN amount ELSE 0 END), 0) AS deposits,
             COALESCE(SUM(CASE WHEN tx_type = 'withdrawal' THEN amount ELSE 0 END), 0) AS withdrawals,
             COUNT(*) AS cnt
           FROM public.emergency_transactions
           WHERE user_id = $1`,
          [userId]
        ),
      ]);

      const tm = trMetricRes.rows[0] || {};
      const trTotal = Number(tm.total_amount || 0);
      const totalKm = Number(tm.total_km || 0);

      return {
        incomes: incRes.rows.map((r) => ({
          sourceType: String(r.source_type),
          title: String(r.title),
          amount: Math.round(Number(r.amount)),
          receivedDate: String(r.received_date),
        })),
        recentTransactions: txRes.rows.map((r) => ({
          date: String(r.date),
          categoryName: String(r.category_name),
          paymentMethod: String(r.payment_method),
          amount: Math.round(Number(r.amount)),
          description: String(r.description),
        })),
        foodByChannel: foodChRes.rows.map((r) => ({
          channel: String(r.channel),
          amount: Math.round(Number(r.total)),
        })),
        foodByMeal: foodMealRes.rows.map((r) => ({
          meal: String(r.meal_type),
          amount: Math.round(Number(r.total)),
        })),
        foodSplit: {
          essentialTotal: Math.round(Number(foodEssRes.rows[0]?.essential_total || 0)),
          discretionaryTotal: Math.round(Number(foodEssRes.rows[0]?.discretionary_total || 0)),
        },
        transportByMode: trModeRes.rows.map((r) => ({
          mode: String(r.mode),
          amount: Math.round(Number(r.total)),
        })),
        transportMetrics: {
          petrolTotal: Math.round(Number(tm.petrol_total || 0)),
          dieselTotal: Math.round(Number(tm.diesel_total || 0)),
          maintenanceTotal: Math.round(Number(tm.maintenance_total || 0)),
          totalDistanceKm: Math.round(totalKm * 10) / 10,
          totalFuelLiters: Math.round(Number(tm.total_liters || 0) * 10) / 10,
          costPerKm: totalKm > 0 ? Number((trTotal / totalKm).toFixed(2)) : 0,
        },
        budgets: budgetRes.rows.map((r) => ({
          categorySlug: String(r.category_slug),
          plannedLimit: Math.round(Number(r.planned_limit)),
          source: String(r.source),
        })),
        goals: goalsRes.rows.map((r) => ({
          title: String(r.title),
          target: Math.round(Number(r.target_amount)),
          allocated: Math.round(Number(r.allocated_amount)),
        })),
        reservations: resRes.rows.map((r) => ({
          title: String(r.title),
          type: String(r.reservation_type),
          amount: Math.round(Number(r.amount)),
        })),
        reminders: remRes.rows.map((r) => ({
          title: String(r.title),
          amount: Math.round(Number(r.amount)),
          dueDate: String(r.due_date),
        })),
        emergencyLedgerSummary: {
          totalDeposits: Math.round(Number(emgTxRes.rows[0]?.deposits || 0)),
          totalWithdrawals: Math.round(Number(emgTxRes.rows[0]?.withdrawals || 0)),
          txCount: Number(emgTxRes.rows[0]?.cnt || 0),
        },
      };
    }),
  ]);

  return {
    snapshot,
    comparison,
    ...extra,
  };
}

function buildRecommendedCategoryCaps(ctx: GroundedFinancialContext) {
  const s = ctx.snapshot;
  const c = ctx.comparison;
  const defaultCategories = [
    { slug: "rent", name: "Rent & Housing", fixed: true },
    { slug: "food", name: "Food & Dining", fixed: false },
    { slug: "transport", name: "Transport & Fuel", fixed: false },
    { slug: "electricity", name: "Electricity & Utilities", fixed: true },
    { slug: "internet", name: "Internet & Broadband", fixed: true },
    { slug: "mobile_recharge", name: "Mobile Recharge", fixed: true },
    { slug: "subscriptions", name: "Subscriptions & OTT", fixed: false },
    { slug: "shopping", name: "Online Shopping", fixed: false },
    { slug: "health", name: "Healthcare & Pharmacy", fixed: true },
    { slug: "other", name: "Other Expenses", fixed: false },
  ];

  const currMap = new Map(s.charts.categoryBreakdown.map((x) => [x.slug, x.amount]));
  const prevMap = new Map(c.categoryComparison.map((x) => [x.slug, x.amountA]));

  return defaultCategories.map((cat) => {
    const curr = currMap.get(cat.slug) || 0;
    const prev = prevMap.get(cat.slug) || 0;
    const baseline =
      curr > 0 && prev > 0 ? Math.round((curr + prev) / 2) : Math.max(curr, prev);

    let recommendedLimit = 0;
    let rationale = "No spend recorded yet; set a custom limit manually if needed.";

    if (baseline > 0 && !cat.fixed) {
      recommendedLimit = Math.round((baseline * 0.88) / 100) * 100;
      rationale = `Discretionary baseline ${formatINR(baseline)} × 0.88 (12% trim) = ${formatINR(recommendedLimit)}.`;
    } else if (baseline > 0) {
      recommendedLimit = Math.round(baseline / 50) * 50;
      rationale = `Essential/fixed baseline ${formatINR(baseline)} preserved at ${formatINR(recommendedLimit)}.`;
    }

    return {
      slug: cat.slug,
      name: cat.name,
      previousSpend: baseline,
      recommendedLimit,
      rationale,
    };
  });
}

function answerWithGroundedLocalAnalyzer(
  question: string,
  ctx: GroundedFinancialContext
): string {
  const q = question.toLowerCase();
  const s = ctx.snapshot;
  const c = ctx.comparison;
  const topCat = s.charts.categoryBreakdown[0];
  const foodCat = s.charts.categoryBreakdown.find((x) => x.slug === "food");
  const transCat = s.charts.categoryBreakdown.find((x) => x.slug === "transport");

  // 1. Unexpected expense affordability
  const affordabilityMatch = q.match(/(?:₹|rs\.?|inr)?\s*(\d[\d,]{2,})/i);
  if (q.includes("afford") || q.includes("unexpected")) {
    const requestedAmount = affordabilityMatch
      ? Number(affordabilityMatch[1].replace(/,/g, ""))
      : 10000;
    const free = s.buckets.freeSavingsAmount;
    const emg = s.buckets.emergencyPocketBalance;
    const calcLine = `Calculation Basis: Free Savings (${formatINR(free)}) + Emergency Pocket (${formatINR(emg)}) = ${formatINR(free + emg)} total accessible safety liquidity (excluding ${formatINR(s.buckets.reservedMoneyTotal)} in Reserved Money).`;
    if (requestedAmount <= free) {
      return `Yes, you can comfortably cover an unexpected expense of ${formatINR(requestedAmount)} from your Free Savings (${formatINR(free)}) without touching your Emergency Pocket (${formatINR(emg)}) or reserved funds.\n\n${calcLine} Remaining Free Savings after expense: ${formatINR(free)} − ${formatINR(requestedAmount)} = ${formatINR(free - requestedAmount)}.`;
    }
    if (requestedAmount <= free + emg) {
      return `Your Free Savings (${formatINR(free)}) alone is ${formatINR(requestedAmount - free)} short of ${formatINR(requestedAmount)}, so covering it requires withdrawing ${formatINR(requestedAmount - free)} from your Emergency Pocket (${formatINR(emg)}). Use the Emergency Pocket only if it is an urgent unexpected need.\n\n${calcLine}`;
    }
    return `An expense of ${formatINR(requestedAmount)} exceeds your combined Free Savings (${formatINR(free)}) and Emergency Pocket (${formatINR(emg)}) by ${formatINR(requestedAmount - (free + emg))}. Avoid dipping into Reserved Money (${formatINR(s.buckets.reservedMoneyTotal)}) and consider phasing or deferring the cost.\n\n${calcLine}`;
  }

  // 2. Month-end prediction / forecast (explicit statistical estimate + calculation basis)
  if (
    q.includes("predict") ||
    q.includes("forecast") ||
    q.includes("month-end") ||
    q.includes("month end") ||
    q.includes("expected")
  ) {
    const p = s.predictions;
    const dailyVelocity = s.elapsedDays > 0 ? Math.round(s.monthly.expenses / s.elapsedDays) : 0;
    const simpleRunRate = Math.round(dailyVelocity * s.daysInMonth);
    return `Statistical Estimate (Not Guaranteed) for ${s.monthLabel} month-end:\n• Expected Month-End Expenses: ${formatINR(p.estimatedMonthEndExpenses)}\n• Expected Food Spend: ${formatINR(p.estimatedFoodExpenses)}\n• Expected Transport Spend: ${formatINR(p.estimatedTransportExpenses)}\n• Expected Remaining Budget: ${formatINR(p.estimatedRemainingBudget)}\n• Expected Net Savings: ${formatINR(p.estimatedSavings)}\n\nCalculation Basis: Over ${s.elapsedDays} of ${s.daysInMonth} days in ${s.monthLabel}, your actual spending is ${formatINR(s.monthly.expenses)} (${formatINR(dailyVelocity)}/day run-rate → ${formatINR(simpleRunRate)} unadjusted run-rate), blended 65% with your trailing 3-month category average (35%) plus ${formatINR(s.monthly.upcomingBillsAmount)} in upcoming unpaid bills. ${p.disclaimer}`;
  }

  // 3. Free savings calculation
  if (q.includes("free savings") || q.includes("unallocated")) {
    const b = s.buckets;
    return `Your current Free Savings Amount is ${formatINR(b.freeSavingsAmount)}.\n\nCalculation Basis (Zero Double-Counting):\n1. General Bank & Cash Balance: ${formatINR(b.generalBankAndCashBalance)} (Opening Bank ${formatINR(s.user.openingBankBalance)} + Opening Cash ${formatINR(s.user.openingCashBalance)} + All-time Income − All-time Expenses)\n2. Less Emergency Pocket (ring-fenced): −${formatINR(b.emergencyPocketBalance)}\n3. Less Reserved Money: −${formatINR(b.reservedMoneyTotal)} (Upcoming Bills ${formatINR(b.upcomingBillsTotal)} + Active Reservations ${formatINR(b.reservationsTotal)} + Goal Allocations ${formatINR(b.goalAllocationsTotal)})\n= Raw Free Savings: ${formatINR(b.freeSavingsRaw)} → Available Free Savings: ${formatINR(b.freeSavingsAmount)}.`;
  }

  // 4. Emergency fund balance
  if (q.includes("emergency")) {
    const e = s.emergency;
    const l = ctx.emergencyLedgerSummary;
    const shortfall = Math.max(0, e.targetAmount - e.currentBalance);
    return `Your Emergency Pocket holds ${formatINR(e.currentBalance)} against your ${formatINR(e.targetAmount)} safety target (${e.progressPct}% funded, covering ~${e.coverageMonths} months of expenses). Recommended monthly top-up: ${formatINR(e.recommendedMonthlyContribution)}.\n\nCalculation Basis:\n• Ledger Reconciliation (${l.txCount} entries): Total Deposits (${formatINR(l.totalDeposits)}) − Total Withdrawals (${formatINR(l.totalWithdrawals)}) = ${formatINR(e.currentBalance)}\n• Progress %: (${formatINR(e.currentBalance)} ÷ ${formatINR(e.targetAmount)}) × 100 = ${e.progressPct}%\n• Coverage Months: ${formatINR(e.currentBalance)} ÷ ${formatINR(Math.max(s.monthly.expenses, 1))} = ${e.coverageMonths} months${shortfall > 0 ? ` (Shortfall: ${formatINR(shortfall)})` : ""}.`;
  }

  // 5. Combined or individual Food & Transport analysis
  const asksFood =
    q.includes("food") || q.includes("meal") || q.includes("grocery") || q.includes("swiggy") || q.includes("zomato");
  const asksTransport =
    q.includes("transport") || q.includes("fuel") || q.includes("petrol") || q.includes("diesel") || q.includes("uber") || q.includes("metro");

  if (asksFood && asksTransport) {
    const foodAmt = foodCat?.amount || 0;
    const trAmt = transCat?.amount || 0;
    const chBreak = ctx.foodByChannel.map((x) => `${x.channel.replace("_", " ")}: ${formatINR(x.amount)}`).join(", ");
    const mealBreak = ctx.foodByMeal.map((x) => `${x.meal}: ${formatINR(x.amount)}`).join(", ");
    const modeBreak = ctx.transportByMode.map((x) => `${x.mode.replace("_", " ")}: ${formatINR(x.amount)}`).join(", ");
    const tm = ctx.transportMetrics;
    return `In ${s.monthLabel}, your combined Food & Transport spend is ${formatINR(foodAmt + trAmt)} out of ${formatINR(s.monthly.expenses)} total expenses (${s.monthly.expenses > 0 ? Math.round(((foodAmt + trAmt) / s.monthly.expenses) * 100) : 0}%).\n• Food & Dining: ${formatINR(foodAmt)} (${foodCat?.percentage || 0}% share${chBreak ? `; channels: ${chBreak}` : ""}${mealBreak ? `; meals: ${mealBreak}` : ""}). Essential groceries/home-cooked: ${formatINR(ctx.foodSplit.essentialTotal)} vs discretionary eating out/delivery: ${formatINR(ctx.foodSplit.discretionaryTotal)}.\n• Transport & Fuel: ${formatINR(trAmt)} (${transCat?.percentage || 0}% share${modeBreak ? `; modes: ${modeBreak}` : ""}). Petrol: ${formatINR(tm.petrolTotal)}, Diesel: ${formatINR(tm.dieselTotal)}, Maintenance: ${formatINR(tm.maintenanceTotal)}${tm.totalDistanceKm > 0 ? ` across ${tm.totalDistanceKm} km (₹${tm.costPerKm}/km)` : ""}.\n\nCalculation Basis: Food (${formatINR(foodAmt)}) + Transport (${formatINR(trAmt)}) = ${formatINR(foodAmt + trAmt)} total; trimming discretionary dining/delivery by 20% (${formatINR(Math.round(ctx.foodSplit.discretionaryTotal * 0.2))}) and short cab trips by 15% (${formatINR(Math.round(trAmt * 0.15))}) saves ~${formatINR(Math.round(ctx.foodSplit.discretionaryTotal * 0.2 + trAmt * 0.15))}/month.`;
  }

  if (asksFood) {
    const foodAmt = foodCat?.amount || 0;
    const foodLimit = foodCat?.budgetLimit || 12000;
    const chBreak = ctx.foodByChannel.map((x) => `${x.channel.replace("_", " ")}: ${formatINR(x.amount)}`).join(", ");
    const mealBreak = ctx.foodByMeal.map((x) => `${x.meal}: ${formatINR(x.amount)}`).join(", ");
    return `In ${s.monthLabel}, you spent ${formatINR(foodAmt)} on Food & Dining (${foodCat?.percentage || 0}% of total expenses).${chBreak ? ` By channel: ${chBreak}.` : ""}${mealBreak ? ` By meal: ${mealBreak}.` : ""}\n\nCalculation Basis:\n• Essential (groceries/home-cooked): ${formatINR(ctx.foodSplit.essentialTotal)} + Discretionary (restaurant/delivery/cafe): ${formatINR(ctx.foodSplit.discretionaryTotal)} = ${formatINR(foodAmt)}\n• Food Budget Variance: ${formatINR(foodLimit)} limit − ${formatINR(foodAmt)} spent = ${formatINR(foodLimit - foodAmt)} (${foodAmt > foodLimit ? "over budget" : "remaining"}). Shifting 25% of discretionary orders (${formatINR(Math.round(ctx.foodSplit.discretionaryTotal * 0.25))}) to groceries boosts savings directly.`;
  }

  if (asksTransport) {
    const trAmt = transCat?.amount || 0;
    const tm = ctx.transportMetrics;
    const modeBreak = ctx.transportByMode.map((x) => `${x.mode.replace("_", " ")}: ${formatINR(x.amount)}`).join(", ");
    return `Your transportation spending in ${s.monthLabel} is ${formatINR(trAmt)} (${transCat?.percentage || 0}% of total spending).${modeBreak ? ` By mode: ${modeBreak}.` : ""}\n\nCalculation Basis:\n• Fuel & Maintenance: Petrol (${formatINR(tm.petrolTotal)}) + Diesel (${formatINR(tm.dieselTotal)}) + Maintenance (${formatINR(tm.maintenanceTotal)}) = ${formatINR(tm.petrolTotal + tm.dieselTotal + tm.maintenanceTotal)}\n• Efficiency: ${tm.totalDistanceKm > 0 ? `${formatINR(trAmt)} ÷ ${tm.totalDistanceKm} km = ₹${tm.costPerKm}/km (${tm.totalFuelLiters} L fuel logged)` : "No distance (km) logged yet to calculate ₹/km"}. Shifting 18% of cab/auto trips saves ~${formatINR(Math.round(trAmt * 0.18))}/month.`;
  }

  // 6. Monthly comparison
  if (q.includes("compare") || q.includes("previous") || q.includes("why did") || q.includes("increase")) {
    const diffExp = c.totals.expensesB - c.totals.expensesA;
    const diffInc = c.totals.incomeB - c.totals.incomeA;
    const diffSav = c.totals.savingsB - c.totals.savingsA;
    const expPct =
      c.totals.expensesA > 0
        ? `${(((c.totals.expensesB - c.totals.expensesA) / c.totals.expensesA) * 100).toFixed(1)}%`
        : "N/A (baseline ₹0)";
    const topIncreases = c.categoryComparison
      .filter((x) => x.diffInr > 0)
      .slice(0, 3)
      .map((x) => `${x.name} (+${formatINR(x.diffInr)})`);
    return `Comparing ${c.labelA} vs ${c.labelB}${c.fairComparisonMode ? ` (Fair Month-to-Date Days 1–${c.elapsedDaysUsed})` : ""}:\n• Income: ${formatINR(c.totals.incomeA)} → ${formatINR(c.totals.incomeB)} (${diffInc >= 0 ? "+" : "−"}${formatINR(Math.abs(diffInc))})\n• Expenses: ${formatINR(c.totals.expensesA)} → ${formatINR(c.totals.expensesB)} (${diffExp >= 0 ? "+" : "−"}${formatINR(Math.abs(diffExp))}, ${expPct})\n• Net Savings: ${formatINR(c.totals.savingsA)} → ${formatINR(c.totals.savingsB)} (${diffSav >= 0 ? "+" : "−"}${formatINR(Math.abs(diffSav))})${topIncreases.length ? `\n• Main Drivers: ${topIncreases.join(", ")}` : ""}\n\nCalculation Basis: ${c.fairComparisonMode ? `Matched Days 1–${c.elapsedDaysUsed} of both months so partial-month totals compare fairly.` : "Full-month calendar totals."} Expense Delta = ${formatINR(c.totals.expensesB)} − ${formatINR(c.totals.expensesA)} = ${diffExp >= 0 ? "+" : "−"}${formatINR(Math.abs(diffExp))}.`;
  }

  // 7. Recommend monthly budgets (explicit per-category calculation basis)
  if (q.includes("budget") && !q.includes("next month") && !q.includes("next-month") && !q.includes("plan")) {
    const caps = buildRecommendedCategoryCaps(ctx).filter((x) => x.previousSpend > 0 || x.recommendedLimit > 0);
    const totalRec = caps.reduce((sum, x) => sum + x.recommendedLimit, 0);
    const activeInc = Math.max(s.monthly.income, c.totals.incomeA || 0);
    const impliedSavings = Math.max(0, activeInc - totalRec);
    const lines = caps.slice(0, 6).map((x) => `• ${x.name}: ${formatINR(x.recommendedLimit)} (${x.rationale})`);
    return `Recommended Monthly Category Budgets based on your real spending history:\n${lines.length ? lines.join("\n") : "• No expense history yet — add income & expenses to generate data-backed category budgets."}\n\nCalculation Basis:\n• Total Recommended Budget = Sum of category limits = ${formatINR(totalRec)}\n• Income Baseline = max(${s.monthLabel} ${formatINR(s.monthly.income)}, ${c.labelA} ${formatINR(c.totals.incomeA)}) = ${formatINR(activeInc)}\n• Implied Monthly Savings = ${formatINR(activeInc)} − ${formatINR(totalRec)} = ${formatINR(impliedSavings)}. Fixed essentials are preserved while discretionary categories are trimmed by ~12%.`;
  }

  // 8. Create next-month financial plan
  if (q.includes("next month") || q.includes("next-month") || q.includes("plan") || q.includes("save next")) {
    const activeInc = Math.max(s.monthly.income, c.totals.incomeA || 0);
    const caps = buildRecommendedCategoryCaps(ctx);
    const recBudget = caps.reduce((sum, x) => sum + x.recommendedLimit, 0);
    const targetSave = Math.max(0, activeInc - recBudget);
    const targetEmg =
      s.emergency.currentBalance < s.emergency.targetAmount
        ? Math.min(s.emergency.recommendedMonthlyContribution, targetSave || s.emergency.recommendedMonthlyContribution)
        : 0;
    const nextLabel = formatMonthLabel(shiftMonthKey(s.monthKey, 1));
    return `Proposed Financial Plan for ${nextLabel}:\n• Income Baseline: ${formatINR(activeInc)}\n• Recommended Total Budget: ${formatINR(recBudget)}\n• Target Monthly Savings: ${formatINR(targetSave)}\n• Emergency Pocket Contribution: ${formatINR(targetEmg)}\n• Upcoming Bill Obligations: ${formatINR(s.buckets.upcomingBillsTotal)}\n\nCalculation Basis: Income Baseline (${formatINR(activeInc)} from max of current & prior month) − Sum of calibrated category limits (${formatINR(recBudget)}) = ${formatINR(targetSave)} target savings. Open Monthly Planning to customize and approve these caps into active monthly budgets.`;
  }

  // 9. Analyse monthly spending / highest spending / reduce expenses
  if (
    q.includes("spend") ||
    q.includes("reduce") ||
    q.includes("cut") ||
    q.includes("where") ||
    q.includes("most") ||
    q.includes("monthly")
  ) {
    const top3 = s.charts.categoryBreakdown
      .slice(0, 3)
      .map((x) => `${x.name}: ${formatINR(x.amount)} (${x.percentage}%)`)
      .join(" | ");
    const pmTop = s.charts.paymentMethods
      .slice(0, 3)
      .map((x) => `${x.label}: ${formatINR(x.amount)}`)
      .join(", ");
    const recentTop = ctx.recentTransactions
      .slice(0, 3)
      .map((t) => `${t.date} ${t.description} (${formatINR(t.amount)})`)
      .join("; ");
    return `Monthly Spending Analysis for ${s.monthLabel}: Total Expenses are ${formatINR(s.monthly.expenses)} against Income of ${formatINR(s.monthly.income)}, leaving Net Savings of ${formatINR(s.monthly.netSavings)} (${s.monthly.savingsRatePct}% savings rate). Highest category: ${topCat ? `${topCat.name} at ${formatINR(topCat.amount)} (${topCat.percentage}%)` : "None recorded yet"}.${top3 ? `\n• Top Categories: ${top3}` : ""}${pmTop ? `\n• Payment Channels: ${pmTop}` : ""}${recentTop ? `\n• Recent Recorded Transactions: ${recentTop}` : ""}\n\nCalculation Basis:\n• Net Savings = Income (${formatINR(s.monthly.income)}) − Expenses (${formatINR(s.monthly.expenses)}) = ${formatINR(s.monthly.netSavings)}\n• Savings Rate = (${formatINR(s.monthly.netSavings)} ÷ ${formatINR(Math.max(s.monthly.income, 1))}) × 100 = ${s.monthly.savingsRatePct}%\n• Remaining Monthly Budget = ${formatINR(s.monthly.budgetLimit)} cap − ${formatINR(s.monthly.expenses)} spent = ${formatINR(s.monthly.remainingBudget)}.`;
  }

  return `Here is your ${s.monthLabel} SmartLife AI Financial Summary:\n• Monthly Income: ${formatINR(s.monthly.income)} | Monthly Expenses: ${formatINR(s.monthly.expenses)}\n• Net Savings: ${formatINR(s.monthly.netSavings)} (${s.monthly.savingsRatePct}% rate)\n• Top Category: ${topCat ? `${topCat.name} (${formatINR(topCat.amount)})` : "None recorded"}\n• Emergency Pocket: ${formatINR(s.emergency.currentBalance)} | Free Savings: ${formatINR(s.buckets.freeSavingsAmount)}\n\nCalculation Basis: Income (${formatINR(s.monthly.income)}) − Expenses (${formatINR(s.monthly.expenses)}) = ${formatINR(s.monthly.netSavings)} net savings; Free Savings = General Balance (${formatINR(s.buckets.generalBankAndCashBalance)}) − Emergency (${formatINR(s.buckets.emergencyPocketBalance)}) − Reserved (${formatINR(s.buckets.reservedMoneyTotal)}) = ${formatINR(s.buckets.freeSavingsAmount)}.`;
}

export async function runFinancialChat(
  userId: string,
  question: string
): Promise<{
  answer: string;
  modelUsed: string;
  mode: "gemini_live" | "grounded_local_fallback";
}> {
  const ctx = await buildGroundedFinancialContext(userId);
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";

  if (!apiKey) {
    return {
      answer: answerWithGroundedLocalAnalyzer(question, ctx),
      modelUsed: "smartlife-grounded-analyzer",
      mode: "grounded_local_fallback",
    };
  }

  try {
    const ai = new GoogleGenAI({ apiKey });
    const prompt = `You are SmartLife AI, an accurate, transparent personal finance advisor for an Indian SaaS user (currency: INR).

STRICT GROUNDING & TRANSPARENCY RULES:
1. Answer ONLY using the verified PostgreSQL financial JSON below. NEVER invent transactions, merchants, dates, categories, or balances. If a metric is 0 or empty, state that explicitly.
2. Explain recommendations in clear, everyday language with exact INR amounts.
3. ALWAYS include a concise "Calculation Basis:" section showing the exact numbers and formula used (e.g. General Balance - Emergency Pocket - Reserved Money = Free Savings; or Elapsed Days daily run-rate for forecasts).
4. Whenever providing predictions, explicitly state they are statistical estimates and not guaranteed.

VERIFIED AUTHORIZED USER FINANCIAL DATA (${ctx.snapshot.monthLabel}):
${JSON.stringify(
  {
    period: {
      monthKey: ctx.snapshot.monthKey,
      monthLabel: ctx.snapshot.monthLabel,
      isIncompleteMonth: ctx.snapshot.isIncompleteMonth,
      elapsedDays: ctx.snapshot.elapsedDays,
      daysInMonth: ctx.snapshot.daysInMonth,
    },
    monthlySummary: ctx.snapshot.monthly,
    fourBuckets: {
      ...ctx.snapshot.buckets,
      openingBankBalance: ctx.snapshot.user.openingBankBalance,
      openingCashBalance: ctx.snapshot.user.openingCashBalance,
    },
    emergencyPocket: {
      ...ctx.snapshot.emergency,
      ledgerTotals: ctx.emergencyLedgerSummary,
    },
    categoryBreakdown: ctx.snapshot.charts.categoryBreakdown,
    activeCategoryBudgets: ctx.budgets,
    paymentMethods: ctx.snapshot.charts.paymentMethods,
    foodAnalysis: {
      byChannel: ctx.foodByChannel,
      byMeal: ctx.foodByMeal,
      split: ctx.foodSplit,
    },
    transportAnalysis: {
      byMode: ctx.transportByMode,
      metrics: ctx.transportMetrics,
    },
    recentTransactions: ctx.recentTransactions,
    incomes: ctx.incomes,
    savingsGoals: ctx.goals,
    activeReservations: ctx.reservations,
    upcomingReminders: ctx.reminders,
    comparisonPrevVsCurr: ctx.comparison,
    estimatedMonthEndForecast: ctx.snapshot.predictions,
  },
  null,
  2
)}

USER QUESTION:
${question}`;

    const response = await ai.models.generateContent({
      model,
      contents: prompt,
    });

    const text = response.text?.trim();
    if (!text) {
      throw new Error("Empty Gemini response");
    }

    return {
      answer: text,
      modelUsed: model,
      mode: "gemini_live",
    };
  } catch (err) {
    console.error("Gemini API error, using grounded fallback:", err);
    return {
      answer: answerWithGroundedLocalAnalyzer(question, ctx),
      modelUsed: "smartlife-grounded-analyzer",
      mode: "grounded_local_fallback",
    };
  }
}

export interface NextMonthPlanPayload {
  targetMonth: string;
  targetMonthLabel: string;
  projectedIncome: number;
  recommendedMonthlyBudget: number;
  savingsTarget: number;
  emergencyContribution: number;
  categoryLimits: {
    slug: string;
    name: string;
    previousSpend: number;
    recommendedLimit: number;
    rationale: string;
  }[];
  upcomingReminders: { title: string; amount: number; dueDate: string }[];
  reductionRecommendations: string[];
  summaryText: string;
  modelUsed: string;
  mode: "gemini_live" | "grounded_local_fallback";
}

export async function generateNextMonthFinancialPlan(
  userId: string,
  requestedTargetMonth?: string
): Promise<NextMonthPlanPayload> {
  const ctx = await buildGroundedFinancialContext(userId);
  const s = ctx.snapshot;
  const targetMonth =
    requestedTargetMonth && /^\d{4}-\d{2}$/.test(requestedTargetMonth)
      ? requestedTargetMonth
      : shiftMonthKey(s.monthKey, 1);

  // Never invent income when user has not recorded salary/income yet
  const projectedIncome = Math.max(
    s.monthly.income,
    ctx.comparison.totals.incomeA || 0
  );

  const categoryLimits = buildRecommendedCategoryCaps(ctx);

  const recommendedMonthlyBudget = categoryLimits.reduce(
    (sum, c) => sum + c.recommendedLimit,
    0
  );
  const emergencyGap = Math.max(
    0,
    s.emergency.targetAmount - s.emergency.currentBalance
  );
  const emergencyContribution =
    emergencyGap > 0 && projectedIncome > 0
      ? Math.min(
          Math.max(3000, Math.round(projectedIncome * 0.08)),
          emergencyGap
        )
      : 0;
  const savingsTarget = Math.max(
    0,
    projectedIncome - recommendedMonthlyBudget
  );

  const foodCap =
    categoryLimits.find((c) => c.slug === "food")?.recommendedLimit || 0;
  const reductionRecommendations: string[] = [
    projectedIncome > 0
      ? `Cap discretionary Shopping & Subscriptions to free up ${formatINR(Math.round(projectedIncome * 0.05))} toward goals.`
      : `Record your monthly salary or income first so SmartLife AI can calculate personalized savings percentages.`,
    foodCap > 0
      ? `Keep Food Delivery under 20% (${formatINR(Math.round(foodCap * 0.2))}) of your ${formatINR(foodCap)} Food budget.`
      : `Log your daily meals and groceries in Food Management to calibrate an accurate monthly Food cap.`,
    emergencyContribution > 0
      ? `Automate ${formatINR(emergencyContribution)} into your Emergency Pocket on salary day before discretionary spending.`
      : s.emergency.targetAmount > 0 && s.emergency.currentBalance >= s.emergency.targetAmount
        ? `Your Emergency Pocket is fully funded; direct ${formatINR(savingsTarget)} into high-priority Savings Goals.`
        : `Add emergency target contributions as income arrives to build a 6-month buffer.`,
  ];

  let summaryText =
    `Recommended ${formatMonthLabel(targetMonth)} budget: ${formatINR(recommendedMonthlyBudget)} against recorded income baseline of ${formatINR(projectedIncome)}, targeting ${formatINR(savingsTarget)} in total savings (including ${formatINR(emergencyContribution)} for your Emergency Pocket). ` +
    `Calculation Basis: Income Baseline (${formatINR(projectedIncome)} = max(${s.monthLabel} ${formatINR(s.monthly.income)}, ${ctx.comparison.labelA} ${formatINR(ctx.comparison.totals.incomeA)})) − Sum of category limits (${formatINR(recommendedMonthlyBudget)}) = ${formatINR(savingsTarget)} Target Savings.`;
  let modelUsed = "smartlife-grounded-planner";
  let mode: "gemini_live" | "grounded_local_fallback" = "grounded_local_fallback";

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (apiKey) {
    try {
      const ai = new GoogleGenAI({ apiKey });
      const prompt = `Write a clear 3-sentence executive summary for this user's ${formatMonthLabel(targetMonth)} financial plan using ONLY these verified INR figures (do NOT invent any balances or transactions), and explicitly state the Calculation Basis:
Recorded Income Baseline: ${formatINR(projectedIncome)} (${s.monthLabel}: ${formatINR(s.monthly.income)}, ${ctx.comparison.labelA}: ${formatINR(ctx.comparison.totals.incomeA)})
Recommended Total Budget: ${formatINR(recommendedMonthlyBudget)}
Target Savings: ${formatINR(savingsTarget)}
Emergency Pocket Contribution: ${formatINR(emergencyContribution)}
Category Limits: ${JSON.stringify(categoryLimits)}`;
      const res = await ai.models.generateContent({
        model: process.env.GEMINI_MODEL || "gemini-2.5-flash",
        contents: prompt,
      });
      if (res.text?.trim()) {
        summaryText = res.text.trim();
        modelUsed = process.env.GEMINI_MODEL || "gemini-2.5-flash";
        mode = "gemini_live";
      }
    } catch (err) {
      console.error("Gemini planning error, using grounded planner:", err);
    }
  }

  return {
    targetMonth,
    targetMonthLabel: formatMonthLabel(targetMonth),
    projectedIncome,
    recommendedMonthlyBudget,
    savingsTarget,
    emergencyContribution,
    categoryLimits,
    upcomingReminders: ctx.reminders,
    reductionRecommendations,
    summaryText,
    modelUsed,
    mode,
  };
}
