import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAuthenticatedUser } from "@/lib/auth";
import { withUserDb } from "@/lib/db";
import {
  computeDedupHash,
  formatINR,
  getCurrentMonthKey,
  getMonthDateRange,
} from "@/lib/format";

const foodSchema = z.object({
  mealType: z.enum(["breakfast", "lunch", "dinner", "snacks", "beverages"]),
  channel: z.enum([
    "restaurant",
    "grocery",
    "food_delivery",
    "home_cooked",
    "cafe",
    "street_food",
  ]),
  amount: z.coerce.number().positive(),
  expenseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  paymentMethod: z
    .enum(["upi", "cash", "debit_card", "credit_card", "net_banking", "wallet"])
    .default("upi"),
  vendor: z.string().max(100).optional(),
  description: z.string().min(2).max(200),
});

export async function GET(req: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const monthKey =
    req.nextUrl.searchParams.get("month") || getCurrentMonthKey();
  const { startDate, endDate } = getMonthDateRange(monthKey);

  try {
    const data = await withUserDb(user.id, async (client) => {
      const itemsRes = await client.query(
        `SELECT id, transaction_id, meal_type, channel, amount,
                to_char(expense_date, 'YYYY-MM-DD') AS expense_date,
                payment_method, vendor, description, is_essential
         FROM public.food_expenses
         WHERE user_id = $1 AND expense_date >= $2::date AND expense_date <= $3::date
         ORDER BY expense_date DESC, created_at DESC`,
        [user.id, startDate, endDate]
      );
      const budgetRes = await client.query(
        `SELECT planned_limit FROM public.monthly_budgets
         WHERE user_id = $1 AND month_key = $2 AND category_slug = 'food'`,
        [user.id, monthKey]
      );

      const items = itemsRes.rows;
      const monthlyTotal = items.reduce((s, r) => s + Number(r.amount), 0);
      const todayStr = new Date().toISOString().slice(0, 10);
      const dailyToday = items
        .filter((r) => r.expense_date === todayStr)
        .reduce((s, r) => s + Number(r.amount), 0);

      const byMealMap = new Map<string, number>();
      const byChannelMap = new Map<string, number>();
      const dailyMap = new Map<string, number>();
      const weeklyTotals = [0, 0, 0, 0, 0];

      let essentialTotal = 0;
      let discretionaryTotal = 0;

      for (const r of items) {
        const amt = Number(r.amount);
        byMealMap.set(r.meal_type, (byMealMap.get(r.meal_type) || 0) + amt);
        byChannelMap.set(r.channel, (byChannelMap.get(r.channel) || 0) + amt);
        dailyMap.set(
          r.expense_date,
          (dailyMap.get(r.expense_date) || 0) + amt
        );
        const day = Number(String(r.expense_date).slice(8, 10)) || 1;
        weeklyTotals[Math.min(4, Math.floor((day - 1) / 7))] += amt;
        if (r.is_essential) essentialTotal += amt;
        else discretionaryTotal += amt;
      }

      const foodBudget = Number(budgetRes.rows[0]?.planned_limit || 12000);
      const deliveryTotal = byChannelMap.get("food_delivery") || 0;
      const restaurantTotal =
        (byChannelMap.get("restaurant") || 0) + (byChannelMap.get("cafe") || 0);

      const suggestions: string[] = [];
      if (monthlyTotal === 0) {
        suggestions.push(
          "Log your meals and grocery purchases to receive personalized food budget optimization insights."
        );
      } else {
        if (deliveryTotal > monthlyTotal * 0.25) {
          suggestions.push(
            `Food delivery makes up ${Math.round((deliveryTotal / monthlyTotal) * 100)}% (${formatINR(deliveryTotal)}) of your monthly food spend. Shifting 2 delivery orders/week to groceries could save ~${formatINR(Math.round(deliveryTotal * 0.35))}/month.`
          );
        }
        if (restaurantTotal > monthlyTotal * 0.35) {
          suggestions.push(
            `Dining out & cafes total ${formatINR(restaurantTotal)}. Setting a weekend restaurant cap of ${formatINR(Math.round(restaurantTotal * 0.7))} keeps you within budget.`
          );
        }
        if (monthlyTotal > foodBudget) {
          suggestions.push(
            `You are ${formatINR(monthlyTotal - foodBudget)} over your ${formatINR(foodBudget)} food budget. Prioritize essential groceries over impulse snacks.`
          );
        } else {
          suggestions.push(
            `You are on track with ${formatINR(foodBudget - monthlyTotal)} remaining in your monthly food budget.`
          );
        }
      }

      return {
        monthKey,
        items,
        summary: {
          monthlyTotal: Math.round(monthlyTotal),
          dailyToday: Math.round(dailyToday),
          foodBudget: Math.round(foodBudget),
          remainingBudget: Math.round(foodBudget - monthlyTotal),
          essentialTotal: Math.round(essentialTotal),
          discretionaryTotal: Math.round(discretionaryTotal),
        },
        byMeal: Array.from(byMealMap.entries()).map(([meal, amount]) => ({
          meal,
          amount: Math.round(amount),
        })),
        byChannel: Array.from(byChannelMap.entries()).map(
          ([channel, amount]) => ({
            channel,
            amount: Math.round(amount),
          })
        ),
        dailySeries: Array.from(dailyMap.entries())
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([date, amount]) => ({ date, amount: Math.round(amount) })),
        weeklySeries: weeklyTotals.map((amount, idx) => ({
          week: `Week ${idx + 1}`,
          amount: Math.round(amount),
        })),
        suggestions,
      };
    });

    return NextResponse.json(data);
  } catch (err) {
    console.error("Food GET error:", err);
    return NextResponse.json(
      { error: "Failed to load food expenses." },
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
    const parsed = foodSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid food expense" },
        { status: 400 }
      );
    }
    const d = parsed.data;
    const isEssential = d.channel === "grocery" || d.channel === "home_cooked";
    const hash = computeDedupHash([
      user.id,
      "food",
      d.mealType,
      d.channel,
      d.amount,
      d.expenseDate,
      d.description,
    ]);

    const created = await withUserDb(user.id, async (client) => {
      const txRes = await client.query<{ id: string }>(
        `INSERT INTO public.transactions
           (user_id, category_slug, category_name, transaction_type, payment_method,
            amount, transaction_date, description, merchant, source_module, dedup_hash)
         VALUES ($1, 'food', 'Food & Dining', 'expense', $2, $3, $4::date, $5, $6, 'food', $7)
         ON CONFLICT (user_id, dedup_hash) DO NOTHING
         RETURNING id`,
        [
          user.id,
          d.paymentMethod,
          d.amount,
          d.expenseDate,
          d.description.trim(),
          d.vendor?.trim() || null,
          hash,
        ]
      );
      if (txRes.rows.length === 0) return null;

      const foodRes = await client.query(
        `INSERT INTO public.food_expenses
           (user_id, transaction_id, meal_type, channel, amount, expense_date,
            payment_method, vendor, description, is_essential)
         VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8, $9, $10)
         RETURNING *`,
        [
          user.id,
          txRes.rows[0].id,
          d.mealType,
          d.channel,
          d.amount,
          d.expenseDate,
          d.paymentMethod,
          d.vendor?.trim() || null,
          d.description.trim(),
          isEssential,
        ]
      );
      return foodRes.rows[0];
    });

    if (!created) {
      return NextResponse.json(
        { error: "Duplicate food expense detected." },
        { status: 409 }
      );
    }

    return NextResponse.json({ item: created }, { status: 201 });
  } catch (err) {
    console.error("Food POST error:", err);
    return NextResponse.json(
      { error: "Failed to save food expense." },
      { status: 500 }
    );
  }
}

const updateFoodSchema = z.object({
  id: z.string().uuid("Valid food expense id is required"),
  mealType: z.enum(["breakfast", "lunch", "dinner", "snacks", "beverages"]).optional(),
  channel: z
    .enum(["restaurant", "grocery", "food_delivery", "home_cooked", "cafe", "street_food"])
    .optional(),
  amount: z.coerce.number().positive().optional(),
  expenseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  paymentMethod: z
    .enum(["upi", "cash", "debit_card", "credit_card", "net_banking", "wallet"])
    .optional(),
  vendor: z.string().max(100).nullable().optional(),
  description: z.string().min(2).max(200).optional(),
});

export async function PATCH(req: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const rawBody = await req.json().catch(() => null);
    if (!rawBody || typeof rawBody !== "object") {
      return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
    }
    const queryId = req.nextUrl.searchParams.get("id");
    const candidate = queryId && !("id" in rawBody) ? { ...rawBody, id: queryId } : rawBody;
    const parsed = updateFoodSchema.safeParse(candidate);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid food expense update" },
        { status: 400 }
      );
    }
    const d = parsed.data;

    const outcome = await withUserDb(user.id, async (client) => {
      const curRes = await client.query<{
        id: string;
        transaction_id: string | null;
        meal_type: string;
        channel: string;
        amount: string;
        expense_date: string;
        payment_method: string;
        vendor: string | null;
        description: string;
      }>(
        `SELECT id, transaction_id, meal_type, channel, amount,
                to_char(expense_date, 'YYYY-MM-DD') AS expense_date,
                payment_method, vendor, description
         FROM public.food_expenses
         WHERE id = $1 AND user_id = $2
         FOR UPDATE`,
        [d.id, user.id]
      );
      if (curRes.rows.length === 0) return { notFound: true as const };
      const cur = curRes.rows[0];

      const nextMealType = d.mealType ?? cur.meal_type;
      const nextChannel = d.channel ?? cur.channel;
      const nextAmount = d.amount ?? Number(cur.amount);
      const nextDate = d.expenseDate ?? cur.expense_date;
      const nextPaymentMethod = d.paymentMethod ?? cur.payment_method;
      const nextVendor = d.vendor !== undefined ? d.vendor?.trim() || null : cur.vendor;
      const nextDescription =
        d.description !== undefined ? d.description.trim() : cur.description;
      const nextEssential = nextChannel === "grocery" || nextChannel === "home_cooked";

      const hash = computeDedupHash([
        user.id,
        "food",
        nextMealType,
        nextChannel,
        nextAmount,
        nextDate,
        nextDescription,
      ]);

      if (cur.transaction_id) {
        const dup = await client.query<{ id: string }>(
          `SELECT id FROM public.transactions WHERE user_id = $1 AND dedup_hash = $2 AND id <> $3`,
          [user.id, hash, cur.transaction_id]
        );
        if (dup.rows.length > 0) return { duplicate: true as const };

        await client.query(
          `UPDATE public.transactions
           SET payment_method = $1, amount = $2, transaction_date = $3::date,
               description = $4, merchant = $5, dedup_hash = $6, updated_at = now()
           WHERE id = $7 AND user_id = $8`,
          [
            nextPaymentMethod,
            nextAmount,
            nextDate,
            nextDescription,
            nextVendor,
            hash,
            cur.transaction_id,
            user.id,
          ]
        );
      }

      const updFood = await client.query(
        `UPDATE public.food_expenses
         SET meal_type = $1, channel = $2, amount = $3, expense_date = $4::date,
             payment_method = $5, vendor = $6, description = $7, is_essential = $8,
             updated_at = now()
         WHERE id = $9 AND user_id = $10
         RETURNING id, transaction_id, meal_type, channel, amount,
                   to_char(expense_date, 'YYYY-MM-DD') AS expense_date,
                   payment_method, vendor, description, is_essential, updated_at`,
        [
          nextMealType,
          nextChannel,
          nextAmount,
          nextDate,
          nextPaymentMethod,
          nextVendor,
          nextDescription,
          nextEssential,
          d.id,
          user.id,
        ]
      );
      return { item: updFood.rows[0] };
    });

    if ("notFound" in outcome) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    if ("duplicate" in outcome) {
      return NextResponse.json(
        { error: "Duplicate food expense detected." },
        { status: 409 }
      );
    }
    return NextResponse.json({ item: outcome.item });
  } catch (err) {
    console.error("Food PATCH error:", err);
    return NextResponse.json(
      { error: "Failed to update food expense." },
      { status: 500 }
    );
  }
}

export async function PUT(req: NextRequest) {
  return PATCH(req);
}

export async function DELETE(req: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const id = req.nextUrl.searchParams.get("id");
  if (!id) {
    return NextResponse.json({ error: "Missing food expense id" }, { status: 400 });
  }

  try {
    const deleted = await withUserDb(user.id, async (client) => {
      const row = await client.query<{ id: string; transaction_id: string | null }>(
        `DELETE FROM public.food_expenses WHERE id = $1 AND user_id = $2 RETURNING id, transaction_id`,
        [id, user.id]
      );
      if (row.rows[0]?.transaction_id) {
        await client.query(
          `DELETE FROM public.transactions WHERE id = $1 AND user_id = $2`,
          [row.rows[0].transaction_id, user.id]
        );
      }
      return row.rows[0] || null;
    });

    if (!deleted) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    return NextResponse.json({ deletedId: deleted.id });
  } catch (err) {
    console.error("Food DELETE error:", err);
    return NextResponse.json(
      { error: "Failed to delete food expense." },
      { status: 500 }
    );
  }
}
