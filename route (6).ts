import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAuthenticatedUser } from "@/lib/auth";
import { withUserDb } from "@/lib/db";
import { getFinancialSnapshot } from "@/lib/finance-engine";

const txSchema = z.object({
  txType: z.enum(["deposit", "withdrawal"]),
  amount: z.coerce.number().positive("Amount must be greater than zero"),
  txDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reason: z.string().min(2).max(200),
});

const targetSchema = z.object({
  targetAmount: z.coerce.number().min(0),
  recommendedMonthlyContribution: z.coerce.number().min(0).optional(),
  notes: z.string().max(300).optional(),
});

export async function GET() {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const [snapshot, details] = await Promise.all([
      getFinancialSnapshot(user.id),
      withUserDb(user.id, async (client) => {
        await client.query(
          `INSERT INTO public.emergency_funds (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`,
          [user.id]
        );
        const fundRes = await client.query(
          `SELECT id, current_balance, target_amount, recommended_monthly_contribution, notes, updated_at
           FROM public.emergency_funds WHERE user_id = $1`,
          [user.id]
        );
        const txRes = await client.query(
          `SELECT id, tx_type, amount, to_char(tx_date, 'YYYY-MM-DD') AS tx_date,
                  reason, balance_after, created_at
           FROM public.emergency_transactions
           WHERE user_id = $1
           ORDER BY tx_date DESC, created_at DESC
           LIMIT 100`,
          [user.id]
        );
        return {
          fund: fundRes.rows[0],
          transactions: txRes.rows,
        };
      }),
    ]);

    const monthlyExpensesBaseline = Math.max(snapshot.monthly.expenses, 25000);
    const ideal6MonthTarget = monthlyExpensesBaseline * 6;
    const currentBalance = Number(details.fund?.current_balance || 0);
    const targetAmount = Number(details.fund?.target_amount || 150000);
    const shortfall = Math.max(0, targetAmount - currentBalance);
    const dynamicRecommendedMonthly =
      shortfall === 0
        ? 0
        : Math.max(
            2000,
            Math.min(
              Math.round(snapshot.buckets.freeSavingsAmount * 0.4) || 5000,
              Math.ceil(shortfall / 10)
            )
          );

    return NextResponse.json({
      fund: {
        ...details.fund,
        current_balance: currentBalance,
        target_amount: targetAmount,
        recommended_monthly_contribution: Number(
          details.fund?.recommended_monthly_contribution || 5000
        ),
      },
      transactions: details.transactions,
      recommendations: {
        ideal6MonthTarget,
        shortfall,
        suggestedMonthlyContribution: dynamicRecommendedMonthly,
        coverageMonths: snapshot.emergency.coverageMonths,
        freeSavingsAvailable: snapshot.buckets.freeSavingsAmount,
      },
    });
  } catch (err) {
    console.error("Emergency GET error:", err);
    return NextResponse.json(
      { error: "Failed to load Emergency Pocket." },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await req.json();
    const parsed = txSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid emergency entry" },
        { status: 400 }
      );
    }
    const d = parsed.data;

    const result = await withUserDb(user.id, async (client) => {
      await client.query(
        `INSERT INTO public.emergency_funds (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`,
        [user.id]
      );
      const fundRes = await client.query<{ id: string; current_balance: string }>(
        `SELECT id, current_balance FROM public.emergency_funds WHERE user_id = $1 FOR UPDATE`,
        [user.id]
      );
      const fund = fundRes.rows[0];
      const current = Number(fund.current_balance);

      if (d.txType === "withdrawal" && d.amount > current) {
        return { error: "Insufficient Emergency Pocket balance for this withdrawal." };
      }

      const nextBalance =
        d.txType === "deposit"
          ? Math.round((current + d.amount) * 100) / 100
          : Math.round((current - d.amount) * 100) / 100;

      await client.query(
        `UPDATE public.emergency_funds SET current_balance = $1, updated_at = now() WHERE id = $2`,
        [nextBalance, fund.id]
      );

      const txRes = await client.query(
        `INSERT INTO public.emergency_transactions
           (user_id, emergency_fund_id, tx_type, amount, tx_date, reason, balance_after)
         VALUES ($1, $2, $3, $4, $5::date, $6, $7)
         RETURNING id, tx_type, amount, to_char(tx_date, 'YYYY-MM-DD') AS tx_date, reason, balance_after`,
        [user.id, fund.id, d.txType, d.amount, d.txDate, d.reason.trim(), nextBalance]
      );

      return { transaction: txRes.rows[0], currentBalance: nextBalance };
    });

    if ("error" in result && result.error) {
      return NextResponse.json({ error: result.error }, { status: 400 });
    }
    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    console.error("Emergency POST error:", err);
    return NextResponse.json(
      { error: "Failed to record emergency transaction." },
      { status: 500 }
    );
  }
}

export async function PATCH(req: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const body = await req.json();
    const parsed = targetSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid target update" },
        { status: 400 }
      );
    }
    const d = parsed.data;
    const updated = await withUserDb(user.id, async (client) => {
      const res = await client.query(
        `UPDATE public.emergency_funds
         SET target_amount = $1,
             recommended_monthly_contribution = COALESCE($2, recommended_monthly_contribution),
             notes = COALESCE($3, notes),
             updated_at = now()
         WHERE user_id = $4
         RETURNING *`,
        [
          d.targetAmount,
          d.recommendedMonthlyContribution ?? null,
          d.notes ?? null,
          user.id,
        ]
      );
      return res.rows[0];
    });
    return NextResponse.json({ fund: updated });
  } catch (err) {
    console.error("Emergency PATCH error:", err);
    return NextResponse.json(
      { error: "Failed to update emergency target." },
      { status: 500 }
    );
  }
}
