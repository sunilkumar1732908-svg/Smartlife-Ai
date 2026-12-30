import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth";
import { withUserDb } from "@/lib/db";
import { compareTwoMonths } from "@/lib/finance-engine";
import {
  formatMonthLabel,
  getCurrentMonthKey,
  getMonthDateRange,
  shiftMonthKey,
} from "@/lib/format";
import { hasFeatureAccess } from "@/lib/subscriptions";

export async function GET(req: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const sp = req.nextUrl.searchParams;
  const currentMonth = getCurrentMonthKey();
  const monthB = sp.get("monthB") || currentMonth;
  const monthA = sp.get("monthA") || shiftMonthKey(monthB, -1);
  const fair = sp.get("fair") !== "false";

  if (!/^\d{4}-\d{2}$/.test(monthA) || !/^\d{4}-\d{2}$/.test(monthB)) {
    return NextResponse.json(
      { error: "monthA and monthB must use YYYY-MM format." },
      { status: 400 }
    );
  }

  const canCompare = hasFeatureAccess(
    user.subscription_tier,
    "month_comparison",
    user.subscription_status,
    user.subscription_expires_at
  );

  try {
    const rangeA = getMonthDateRange(monthA);
    const rangeB = getMonthDateRange(monthB);

    const basicSummary = await withUserDb(user.id, async (client) => {
      const [incA, incB, expA, expB] = await Promise.all([
        client.query<{ t: string }>(
          `SELECT COALESCE(SUM(amount), 0) AS t FROM public.income_records
           WHERE user_id = $1 AND received_date >= $2::date AND received_date <= $3::date`,
          [user.id, rangeA.startDate, rangeA.endDate]
        ),
        client.query<{ t: string }>(
          `SELECT COALESCE(SUM(amount), 0) AS t FROM public.income_records
           WHERE user_id = $1 AND received_date >= $2::date AND received_date <= $3::date`,
          [user.id, rangeB.startDate, rangeB.endDate]
        ),
        client.query<{ t: string }>(
          `SELECT COALESCE(SUM(amount), 0) AS t FROM public.transactions
           WHERE user_id = $1 AND transaction_date >= $2::date AND transaction_date <= $3::date`,
          [user.id, rangeA.startDate, rangeA.endDate]
        ),
        client.query<{ t: string }>(
          `SELECT COALESCE(SUM(amount), 0) AS t FROM public.transactions
           WHERE user_id = $1 AND transaction_date >= $2::date AND transaction_date <= $3::date`,
          [user.id, rangeB.startDate, rangeB.endDate]
        ),
      ]);

      const incomeA = Math.round(Number(incA.rows[0]?.t || 0));
      const incomeB = Math.round(Number(incB.rows[0]?.t || 0));
      const expensesA = Math.round(Number(expA.rows[0]?.t || 0));
      const expensesB = Math.round(Number(expB.rows[0]?.t || 0));

      return {
        monthA,
        monthB,
        labelA: formatMonthLabel(monthA),
        labelB: formatMonthLabel(monthB),
        incomeA,
        incomeB,
        incomeDiffInr: incomeB - incomeA,
        expensesA,
        expensesB,
        expensesDiffInr: expensesB - expensesA,
        savingsA: incomeA - expensesA,
        savingsB: incomeB - expensesB,
        savingsDiffInr: incomeB - expensesB - (incomeA - expensesA),
      };
    });

    const comparison = canCompare
      ? await compareTwoMonths(user.id, monthA, monthB, fair)
      : null;

    return NextResponse.json({
      monthA,
      monthB,
      fairMode: fair,
      comparisonLocked: !canCompare,
      basicSummary,
      comparison,
    });
  } catch (err) {
    console.error("Comparison GET error:", err);
    return NextResponse.json(
      { error: "Failed to calculate monthly comparison." },
      { status: 500 }
    );
  }
}
