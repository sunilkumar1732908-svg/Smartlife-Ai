import { withUserDb } from "./db";
import {
  formatINR,
  formatMonthLabel,
  getCurrentMonthKey,
  getMonthDateRange,
  shiftMonthKey,
} from "./format";

export interface FinancialSnapshot {
  monthKey: string;
  monthLabel: string;
  isIncompleteMonth: boolean;
  elapsedDays: number;
  daysInMonth: number;
  user: {
    id: string;
    email: string;
    fullName: string;
    role: "user" | "admin";
    subscriptionTier: "free" | "basic" | "standard" | "premium_ai";
    subscriptionStatus: "active" | "expired" | "cancelled";
    subscriptionExpiresAt: string | null;
    aiQueriesUsed: number;
    aiMonthlyLimit: number;
    openingBankBalance: number;
    openingCashBalance: number;
    isSampleAccount: boolean;
  };
  buckets: {
    generalBankAndCashBalance: number;
    emergencyPocketBalance: number;
    reservedMoneyTotal: number;
    upcomingBillsTotal: number;
    reservationsTotal: number;
    goalAllocationsTotal: number;
    freeSavingsRaw: number;
    freeSavingsAmount: number;
  };
  monthly: {
    income: number;
    expenses: number;
    netSavings: number;
    savingsRatePct: number;
    budgetLimit: number;
    remainingBudget: number;
    upcomingBillsCount: number;
    upcomingBillsAmount: number;
    healthScore: number;
    healthLabel: "Excellent" | "Healthy" | "Watchful" | "At Risk";
  };
  emergency: {
    id: string;
    currentBalance: number;
    targetAmount: number;
    progressPct: number;
    recommendedMonthlyContribution: number;
    coverageMonths: number;
  };
  charts: {
    incomeVsExpenses: {
      monthKey: string;
      label: string;
      income: number;
      expenses: number;
      savings: number;
    }[];
    categoryBreakdown: {
      slug: string;
      name: string;
      amount: number;
      percentage: number;
      color: string;
      budgetLimit: number;
    }[];
    weeklySpending: {
      week: string;
      food: number;
      transport: number;
      other: number;
      total: number;
    }[];
    paymentMethods: {
      method: string;
      label: string;
      amount: number;
      count: number;
    }[];
  };
  predictions: {
    isEstimate: true;
    disclaimer: string;
    estimatedMonthEndExpenses: number;
    estimatedFoodExpenses: number;
    estimatedTransportExpenses: number;
    estimatedRemainingBudget: number;
    estimatedSavings: number;
  };
}

export interface MonthComparison {
  monthA: string;
  monthB: string;
  labelA: string;
  labelB: string;
  fairComparisonMode: boolean;
  elapsedDaysUsed: number;
  totals: {
    incomeA: number;
    incomeB: number;
    expensesA: number;
    expensesB: number;
    savingsA: number;
    savingsB: number;
    foodA: number;
    foodB: number;
    transportA: number;
    transportB: number;
    shoppingA: number;
    shoppingB: number;
    billsA: number;
    billsB: number;
    upiA: number;
    upiB: number;
    cashA: number;
    cashB: number;
    cardA: number;
    cardB: number;
  };
  categoryComparison: {
    slug: string;
    name: string;
    amountA: number;
    amountB: number;
    diffInr: number;
    diffPct: number | null;
  }[];
  improvements: string[];
}

const CATEGORY_COLORS: Record<string, string> = {
  food: "#0D6E52",
  transport: "#0284C7",
  shopping: "#D97706",
  electricity: "#DC2626",
  mobile_recharge: "#0F766E",
  internet: "#2563EB",
  rent: "#475569",
  subscriptions: "#B45309",
  health: "#059669",
  other: "#64748B",
};

const PAYMENT_LABELS: Record<string, string> = {
  upi: "UPI",
  cash: "Cash",
  debit_card: "Debit Card",
  credit_card: "Credit Card",
  net_banking: "Net Banking",
  wallet: "Wallet",
};

function calcPctDiff(prev: number, curr: number): number | null {
  if (prev === 0 && curr === 0) return 0;
  if (prev === 0) return null;
  return Number((((curr - prev) / prev) * 100).toFixed(1));
}

export async function getFinancialSnapshot(
  userId: string,
  requestedMonthKey?: string
): Promise<FinancialSnapshot> {
  const now = new Date();
  const currentCalendarMonth = getCurrentMonthKey(now);
  const monthKey =
    requestedMonthKey && /^\d{4}-\d{2}$/.test(requestedMonthKey)
      ? requestedMonthKey
      : currentCalendarMonth;

  const { startDate, endDate, daysInMonth } = getMonthDateRange(monthKey);
  const isIncompleteMonth = monthKey === currentCalendarMonth;
  const elapsedDays = isIncompleteMonth ? now.getDate() : daysInMonth;

  return withUserDb(userId, async (client) => {
    const userRes = await client.query(
      `SELECT u.id, u.email, u.full_name, u.role, u.subscription_tier, u.subscription_status,
              u.subscription_expires_at, u.ai_queries_used, u.opening_bank_balance,
              u.opening_cash_balance, u.is_sample_account,
              COALESCE(p.ai_monthly_limit, 5) AS ai_monthly_limit
       FROM public.users u
       LEFT JOIN public.subscription_plans p ON p.code = u.subscription_tier
       WHERE u.id = $1`,
      [userId]
    );

    if (userRes.rows.length === 0) {
      throw new Error("User profile not found.");
    }
    const u = userRes.rows[0];

    const allIncomeRes = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS total FROM public.income_records WHERE user_id = $1`,
      [userId]
    );
    const allTxRes = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS total FROM public.transactions WHERE user_id = $1`,
      [userId]
    );
    const monthIncomeRes = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS total FROM public.income_records
       WHERE user_id = $1 AND received_date >= $2::date AND received_date <= $3::date`,
      [userId, startDate, endDate]
    );
    const monthTxRes = await client.query(
      `SELECT id, category_slug, category_name, transaction_type, payment_method, amount,
              to_char(transaction_date, 'YYYY-MM-DD') AS tx_date
       FROM public.transactions
       WHERE user_id = $1 AND transaction_date >= $2::date AND transaction_date <= $3::date`,
      [userId, startDate, endDate]
    );
    const emgRes = await client.query(
      `SELECT id, current_balance, target_amount, recommended_monthly_contribution
       FROM public.emergency_funds WHERE user_id = $1`,
      [userId]
    );
    const goalsRes = await client.query(
      `SELECT COALESCE(SUM(allocated_amount), 0) AS total FROM public.savings_goals WHERE user_id = $1`,
      [userId]
    );
    const reservesRes = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS total FROM public.financial_reservations
       WHERE user_id = $1 AND is_active = true`,
      [userId]
    );
    const remindersRes = await client.query(
      `SELECT id, amount, due_date, status FROM public.payment_reminders
       WHERE user_id = $1 AND status IN ('upcoming', 'overdue')`,
      [userId]
    );
    const budgetsRes = await client.query(
      `SELECT category_slug, planned_limit FROM public.monthly_budgets
       WHERE user_id = $1 AND month_key = $2`,
      [userId, monthKey]
    );
    const sixMonthIncomeRes = await client.query(
      `SELECT to_char(received_date, 'YYYY-MM') AS mk, COALESCE(SUM(amount), 0) AS total
       FROM public.income_records
       WHERE user_id = $1 AND received_date >= $2::date
       GROUP BY 1`,
      [userId, `${shiftMonthKey(monthKey, -5)}-01`]
    );
    const sixMonthTxRes = await client.query(
      `SELECT to_char(transaction_date, 'YYYY-MM') AS mk, COALESCE(SUM(amount), 0) AS total
       FROM public.transactions
       WHERE user_id = $1 AND transaction_date >= $2::date
       GROUP BY 1`,
      [userId, `${shiftMonthKey(monthKey, -5)}-01`]
    );
    const trailingAvgRes = await client.query(
      `SELECT category_slug, COALESCE(SUM(amount), 0) AS total
       FROM public.transactions
       WHERE user_id = $1
         AND transaction_date >= $2::date
         AND transaction_date < $3::date
       GROUP BY category_slug`,
      [userId, `${shiftMonthKey(monthKey, -3)}-01`, startDate]
    );

    const openingBank = Number(u.opening_bank_balance || 0);
    const openingCash = Number(u.opening_cash_balance || 0);
    const allTimeIncome = Number(allIncomeRes.rows[0]?.total || 0);
    const allTimeExpenses = Number(allTxRes.rows[0]?.total || 0);

    // 4-Bucket Free Savings reconciliation (strictly zero double-counting)
    const generalBankAndCashBalance =
      openingBank + openingCash + allTimeIncome - allTimeExpenses;

    const emgRow = emgRes.rows[0];
    const emergencyPocketBalance = Number(emgRow?.current_balance || 0);
    const emergencyTarget = Number(emgRow?.target_amount || 150000);
    const recommendedMonthlyContribution = Number(
      emgRow?.recommended_monthly_contribution || 5000
    );

    const upcomingBillsTotal = remindersRes.rows.reduce(
      (sum, r) => sum + Number(r.amount || 0),
      0
    );
    const reservationsTotal = Number(reservesRes.rows[0]?.total || 0);
    const goalAllocationsTotal = Number(goalsRes.rows[0]?.total || 0);
    const reservedMoneyTotal =
      upcomingBillsTotal + reservationsTotal + goalAllocationsTotal;

    const freeSavingsRaw =
      generalBankAndCashBalance - emergencyPocketBalance - reservedMoneyTotal;
    const freeSavingsAmount = Math.max(0, freeSavingsRaw);

    // Monthly calculations
    const monthlyIncome = Number(monthIncomeRes.rows[0]?.total || 0);
    const monthTxs = monthTxRes.rows;
    const monthlyExpenses = monthTxs.reduce(
      (sum, t) => sum + Number(t.amount || 0),
      0
    );
    const monthlyNetSavings = monthlyIncome - monthlyExpenses;
    const savingsRatePct =
      monthlyIncome > 0
        ? Number(((monthlyNetSavings / monthlyIncome) * 100).toFixed(1))
        : 0;

    // Budgets
    const budgetMap = new Map<string, number>();
    for (const b of budgetsRes.rows) {
      budgetMap.set(String(b.category_slug), Number(b.planned_limit));
    }
    const overallBudget = budgetMap.get("overall");
    const summedCategoryBudgets = Array.from(budgetMap.entries())
      .filter(([slug]) => slug !== "overall")
      .reduce((sum, [, val]) => sum + val, 0);
    const budgetLimit =
      overallBudget !== undefined
        ? overallBudget
        : summedCategoryBudgets > 0
          ? summedCategoryBudgets
          : monthlyIncome > 0
            ? Math.round(monthlyIncome * 0.75)
            : 50000;
    const remainingBudget = budgetLimit - monthlyExpenses;

    // Upcoming bills due within selected month or overdue
    const monthBills = remindersRes.rows.filter((r) => {
      const d = new Date(String(r.due_date)).toISOString().slice(0, 10);
      return d <= endDate;
    });
    const upcomingBillsAmount = monthBills.reduce(
      (sum, r) => sum + Number(r.amount || 0),
      0
    );

    // Financial Health Score (0-100)
    let healthScore = 0;
    if (monthlyIncome > 0) {
      healthScore += Math.min(35, Math.max(0, (savingsRatePct / 30) * 35));
    } else if (monthlyExpenses === 0) {
      healthScore += 20;
    }
    const baselineExpense = monthlyExpenses > 0 ? monthlyExpenses : 30000;
    const coverageMonths = Number(
      (emergencyPocketBalance / baselineExpense).toFixed(1)
    );
    healthScore += Math.min(25, (coverageMonths / 3) * 25);
    if (budgetLimit > 0) {
      const usageRatio = monthlyExpenses / budgetLimit;
      healthScore +=
        usageRatio <= 1 ? 20 : Math.max(0, 20 - (usageRatio - 1) * 40);
    }
    healthScore += freeSavingsRaw >= 0 ? 20 : Math.max(0, 10);
    healthScore = Math.round(Math.min(100, Math.max(0, healthScore)));

    const healthLabel: FinancialSnapshot["monthly"]["healthLabel"] =
      healthScore >= 80
        ? "Excellent"
        : healthScore >= 60
          ? "Healthy"
          : healthScore >= 40
            ? "Watchful"
            : "At Risk";

    // Category Breakdown
    const catTotals = new Map<string, { name: string; amount: number }>();
    for (const t of monthTxs) {
      const slug = String(t.category_slug || "other");
      const name = String(t.category_name || slug);
      const prev = catTotals.get(slug) || { name, amount: 0 };
      prev.amount += Number(t.amount || 0);
      catTotals.set(slug, prev);
    }
    const categoryBreakdown = Array.from(catTotals.entries())
      .map(([slug, info]) => ({
        slug,
        name: info.name,
        amount: Math.round(info.amount * 100) / 100,
        percentage:
          monthlyExpenses > 0
            ? Number(((info.amount / monthlyExpenses) * 100).toFixed(1))
            : 0,
        color: CATEGORY_COLORS[slug] || "#475569",
        budgetLimit: budgetMap.get(slug) || 0,
      }))
      .sort((a, b) => b.amount - a.amount);

    // Weekly Spending inside selected month (W1: 1-7, W2: 8-14, W3: 15-21, W4: 22-28, W5: 29-31)
    const weekBuckets = [
      { week: "Week 1", food: 0, transport: 0, other: 0, total: 0 },
      { week: "Week 2", food: 0, transport: 0, other: 0, total: 0 },
      { week: "Week 3", food: 0, transport: 0, other: 0, total: 0 },
      { week: "Week 4", food: 0, transport: 0, other: 0, total: 0 },
      { week: "Week 5", food: 0, transport: 0, other: 0, total: 0 },
    ];
    for (const t of monthTxs) {
      const day = Number(String(t.tx_date).slice(8, 10)) || 1;
      const idx = Math.min(4, Math.floor((day - 1) / 7));
      const amt = Number(t.amount || 0);
      if (t.category_slug === "food") weekBuckets[idx].food += amt;
      else if (t.category_slug === "transport")
        weekBuckets[idx].transport += amt;
      else weekBuckets[idx].other += amt;
      weekBuckets[idx].total += amt;
    }

    // Payment Method Analysis
    const pmMap = new Map<string, { amount: number; count: number }>();
    for (const t of monthTxs) {
      const m = String(t.payment_method || "upi");
      const curr = pmMap.get(m) || { amount: 0, count: 0 };
      curr.amount += Number(t.amount || 0);
      curr.count += 1;
      pmMap.set(m, curr);
    }
    const paymentMethods = Array.from(pmMap.entries())
      .map(([method, data]) => ({
        method,
        label: PAYMENT_LABELS[method] || method,
        amount: Math.round(data.amount),
        count: data.count,
      }))
      .sort((a, b) => b.amount - a.amount);

    // 6-Month Income vs Expenses + Savings trend
    const incByMonth = new Map<string, number>();
    for (const r of sixMonthIncomeRes.rows) {
      incByMonth.set(String(r.mk), Number(r.total || 0));
    }
    const expByMonth = new Map<string, number>();
    for (const r of sixMonthTxRes.rows) {
      expByMonth.set(String(r.mk), Number(r.total || 0));
    }
    const incomeVsExpenses = Array.from({ length: 6 }, (_, i) => {
      const mk = shiftMonthKey(monthKey, i - 5);
      const inc = Math.round(incByMonth.get(mk) || 0);
      const exp = Math.round(expByMonth.get(mk) || 0);
      return {
        monthKey: mk,
        label: formatMonthLabel(mk),
        income: inc,
        expenses: exp,
        savings: inc - exp,
      };
    });

    // Statistical Predictions (Explicitly labeled as estimates)
    const trailingTotals = new Map<string, number>();
    let trailingAll = 0;
    for (const r of trailingAvgRes.rows) {
      const amt = Number(r.total || 0) / 3;
      trailingTotals.set(String(r.category_slug), amt);
      trailingAll += amt;
    }

    const foodActual =
      catTotals.get("food")?.amount || 0;
    const transportActual =
      catTotals.get("transport")?.amount || 0;

    const projectMetric = (actual: number, trailingMonthlyAvg: number) => {
      if (!isIncompleteMonth) return Math.round(actual);
      const dailyVelocity = elapsedDays > 0 ? actual / elapsedDays : 0;
      const runRateProj = dailyVelocity * daysInMonth;
      if (trailingMonthlyAvg > 0 && actual > 0) {
        // Blend current month daily velocity with trailing 3-month baseline
        return Math.round(runRateProj * 0.65 + trailingMonthlyAvg * 0.35);
      }
      return Math.round(runRateProj > 0 ? runRateProj : trailingMonthlyAvg);
    };

    const estimatedFoodExpenses = projectMetric(
      foodActual,
      trailingTotals.get("food") || 0
    );
    const estimatedTransportExpenses = projectMetric(
      transportActual,
      trailingTotals.get("transport") || 0
    );
    const estimatedMonthEndExpenses =
      projectMetric(monthlyExpenses, trailingAll) +
      (isIncompleteMonth ? upcomingBillsAmount : 0);
    const estimatedRemainingBudget = Math.round(
      budgetLimit - estimatedMonthEndExpenses
    );
    const estimatedSavings = Math.round(
      monthlyIncome - estimatedMonthEndExpenses
    );

    return {
      monthKey,
      monthLabel: formatMonthLabel(monthKey),
      isIncompleteMonth,
      elapsedDays,
      daysInMonth,
      user: {
        id: String(u.id),
        email: String(u.email),
        fullName: String(u.full_name),
        role: u.role === "admin" ? "admin" : "user",
        subscriptionTier: u.subscription_tier,
        subscriptionStatus: u.subscription_status,
        subscriptionExpiresAt: u.subscription_expires_at
          ? new Date(String(u.subscription_expires_at)).toISOString()
          : null,
        aiQueriesUsed: Number(u.ai_queries_used || 0),
        aiMonthlyLimit: Number(u.ai_monthly_limit ?? 5),
        openingBankBalance: openingBank,
        openingCashBalance: openingCash,
        isSampleAccount: Boolean(u.is_sample_account),
      },
      buckets: {
        generalBankAndCashBalance: Math.round(generalBankAndCashBalance),
        emergencyPocketBalance: Math.round(emergencyPocketBalance),
        reservedMoneyTotal: Math.round(reservedMoneyTotal),
        upcomingBillsTotal: Math.round(upcomingBillsTotal),
        reservationsTotal: Math.round(reservationsTotal),
        goalAllocationsTotal: Math.round(goalAllocationsTotal),
        freeSavingsRaw: Math.round(freeSavingsRaw),
        freeSavingsAmount: Math.round(freeSavingsAmount),
      },
      monthly: {
        income: Math.round(monthlyIncome),
        expenses: Math.round(monthlyExpenses),
        netSavings: Math.round(monthlyNetSavings),
        savingsRatePct,
        budgetLimit: Math.round(budgetLimit),
        remainingBudget: Math.round(remainingBudget),
        upcomingBillsCount: monthBills.length,
        upcomingBillsAmount: Math.round(upcomingBillsAmount),
        healthScore,
        healthLabel,
      },
      emergency: {
        id: String(emgRow?.id || ""),
        currentBalance: Math.round(emergencyPocketBalance),
        targetAmount: Math.round(emergencyTarget),
        progressPct:
          emergencyTarget > 0
            ? Math.min(
                100,
                Math.round((emergencyPocketBalance / emergencyTarget) * 100)
              )
            : 0,
        recommendedMonthlyContribution: Math.round(
          recommendedMonthlyContribution
        ),
        coverageMonths,
      },
      charts: {
        incomeVsExpenses,
        categoryBreakdown,
        weeklySpending: weekBuckets,
        paymentMethods,
      },
      predictions: {
        isEstimate: true,
        disclaimer:
          "Statistical estimate based on your current spending velocity, trailing 3-month baseline, and unpaid scheduled bills — not a guaranteed final figure.",
        estimatedMonthEndExpenses,
        estimatedFoodExpenses,
        estimatedTransportExpenses,
        estimatedRemainingBudget,
        estimatedSavings,
      },
    };
  });
}

export async function compareTwoMonths(
  userId: string,
  monthAInput?: string,
  monthBInput?: string,
  useEquivalentElapsedDays = true
): Promise<MonthComparison> {
  const now = new Date();
  const currentMonth = getCurrentMonthKey(now);
  const monthB =
    monthBInput && /^\d{4}-\d{2}$/.test(monthBInput)
      ? monthBInput
      : currentMonth;
  const monthA =
    monthAInput && /^\d{4}-\d{2}$/.test(monthAInput)
      ? monthAInput
      : shiftMonthKey(monthB, -1);

  const rangeA = getMonthDateRange(monthA);
  const rangeB = getMonthDateRange(monthB);

  const isMonthBIncomplete = monthB === currentMonth;
  const fairComparisonMode = Boolean(
    useEquivalentElapsedDays && isMonthBIncomplete
  );
  const elapsedDaysUsed = fairComparisonMode
    ? Math.min(now.getDate(), rangeA.daysInMonth, rangeB.daysInMonth)
    : Math.max(rangeA.daysInMonth, rangeB.daysInMonth);

  const endDateA = fairComparisonMode
    ? `${monthA}-${String(Math.min(now.getDate(), rangeA.daysInMonth)).padStart(2, "0")}`
    : rangeA.endDate;
  const endDateB = fairComparisonMode
    ? `${monthB}-${String(Math.min(now.getDate(), rangeB.daysInMonth)).padStart(2, "0")}`
    : rangeB.endDate;

  return withUserDb(userId, async (client) => {
    const incA = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS total FROM public.income_records
       WHERE user_id = $1 AND received_date >= $2::date AND received_date <= $3::date`,
      [userId, rangeA.startDate, endDateA]
    );
    const incB = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS total FROM public.income_records
       WHERE user_id = $1 AND received_date >= $2::date AND received_date <= $3::date`,
      [userId, rangeB.startDate, endDateB]
    );
    const txA = await client.query(
      `SELECT category_slug, category_name, payment_method, amount
       FROM public.transactions
       WHERE user_id = $1 AND transaction_date >= $2::date AND transaction_date <= $3::date`,
      [userId, rangeA.startDate, endDateA]
    );
    const txB = await client.query(
      `SELECT category_slug, category_name, payment_method, amount
       FROM public.transactions
       WHERE user_id = $1 AND transaction_date >= $2::date AND transaction_date <= $3::date`,
      [userId, rangeB.startDate, endDateB]
    );

    const summarize = (rows: Record<string, unknown>[]) => {
      let total = 0;
      let food = 0;
      let transport = 0;
      let shopping = 0;
      let bills = 0;
      let upi = 0;
      let cash = 0;
      let card = 0;
      const byCategory = new Map<string, { name: string; amount: number }>();

      for (const r of rows) {
        const amt = Number(r.amount || 0);
        const slug = String(r.category_slug || "other");
        const name = String(r.category_name || slug);
        const pm = String(r.payment_method || "upi");

        total += amt;
        if (slug === "food") food += amt;
        else if (slug === "transport") transport += amt;
        else if (slug === "shopping") shopping += amt;
        else if (
          ["electricity", "mobile_recharge", "internet", "subscriptions", "bills"].includes(
            slug
          )
        )
          bills += amt;

        if (pm === "upi") upi += amt;
        else if (pm === "cash") cash += amt;
        else if (pm === "debit_card" || pm === "credit_card") card += amt;

        const curr = byCategory.get(slug) || { name, amount: 0 };
        curr.amount += amt;
        byCategory.set(slug, curr);
      }
      return {
        total,
        food,
        transport,
        shopping,
        bills,
        upi,
        cash,
        card,
        byCategory,
      };
    };

    const sumA = summarize(txA.rows);
    const sumB = summarize(txB.rows);
    const incomeA = Math.round(Number(incA.rows[0]?.total || 0));
    const incomeB = Math.round(Number(incB.rows[0]?.total || 0));
    const savingsA = incomeA - Math.round(sumA.total);
    const savingsB = incomeB - Math.round(sumB.total);

    const allSlugs = new Set([
      ...sumA.byCategory.keys(),
      ...sumB.byCategory.keys(),
    ]);
    const categoryComparison = Array.from(allSlugs)
      .map((slug) => {
        const a = Math.round(sumA.byCategory.get(slug)?.amount || 0);
        const b = Math.round(sumB.byCategory.get(slug)?.amount || 0);
        const name =
          sumB.byCategory.get(slug)?.name ||
          sumA.byCategory.get(slug)?.name ||
          slug;
        return {
          slug,
          name,
          amountA: a,
          amountB: b,
          diffInr: b - a,
          diffPct: calcPctDiff(a, b),
        };
      })
      .sort((x, y) => Math.abs(y.diffInr) - Math.abs(x.diffInr));

    const improvements: string[] = [];
    const expDiff = Math.round(sumB.total - sumA.total);
    if (expDiff < 0) {
      improvements.push(
        `Overall expenses dropped by ${formatINR(Math.abs(expDiff))} compared to ${formatMonthLabel(monthA)}.`
      );
    } else if (expDiff > 0) {
      improvements.push(
        `Overall expenses rose by ${formatINR(expDiff)} compared to ${formatMonthLabel(monthA)}.`
      );
    } else {
      improvements.push(
        `Spending remained unchanged between ${formatMonthLabel(monthA)} and ${formatMonthLabel(monthB)}.`
      );
    }

    for (const row of categoryComparison.slice(0, 3)) {
      if (row.diffInr > 0) {
        improvements.push(
          `${row.name} increased by ${formatINR(row.diffInr)}${row.diffPct !== null ? ` (+${row.diffPct}%)` : ""}. Review discretionary purchases in this category.`
        );
      } else if (row.diffInr < 0) {
        improvements.push(
          `Great discipline in ${row.name}: reduced by ${formatINR(Math.abs(row.diffInr))}${row.diffPct !== null ? ` (${row.diffPct}%)` : ""}.`
        );
      }
    }

    if (savingsB > savingsA) {
      improvements.push(
        `Net monthly savings improved by ${formatINR(savingsB - savingsA)}.`
      );
    } else if (savingsB < savingsA) {
      improvements.push(
        `Net monthly savings dipped by ${formatINR(savingsA - savingsB)}; consider shifting non-essential outflows toward Free Savings.`
      );
    }

    return {
      monthA,
      monthB,
      labelA: formatMonthLabel(monthA),
      labelB: formatMonthLabel(monthB),
      fairComparisonMode,
      elapsedDaysUsed,
      totals: {
        incomeA,
        incomeB,
        expensesA: Math.round(sumA.total),
        expensesB: Math.round(sumB.total),
        savingsA,
        savingsB,
        foodA: Math.round(sumA.food),
        foodB: Math.round(sumB.food),
        transportA: Math.round(sumA.transport),
        transportB: Math.round(sumB.transport),
        shoppingA: Math.round(sumA.shopping),
        shoppingB: Math.round(sumB.shopping),
        billsA: Math.round(sumA.bills),
        billsB: Math.round(sumB.bills),
        upiA: Math.round(sumA.upi),
        upiB: Math.round(sumB.upi),
        cashA: Math.round(sumA.cash),
        cashB: Math.round(sumB.cash),
        cardA: Math.round(sumA.card),
        cardB: Math.round(sumB.card),
      },
      categoryComparison,
      improvements,
    };
  });
}
