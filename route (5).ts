import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAuthenticatedUser } from "@/lib/auth";
import { withUserDb } from "@/lib/db";
import {
  computeDedupHash,
  getCurrentMonthKey,
  getMonthDateRange,
} from "@/lib/format";

const transportSchema = z.object({
  mode: z.enum([
    "bus",
    "train",
    "auto",
    "taxi",
    "uber",
    "personal_vehicle",
    "metro",
    "other",
  ]),
  expenseSubtype: z.enum([
    "fare",
    "petrol",
    "diesel",
    "ev_charging",
    "maintenance",
    "parking_toll",
    "other",
  ]),
  amount: z.coerce.number().positive(),
  expenseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  paymentMethod: z
    .enum(["upi", "cash", "debit_card", "credit_card", "net_banking", "wallet"])
    .default("upi"),
  distanceKm: z.coerce.number().min(0).optional(),
  fuelLiters: z.coerce.number().min(0).optional(),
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
        `SELECT id, transaction_id, mode, expense_subtype, amount,
                to_char(expense_date, 'YYYY-MM-DD') AS expense_date,
                payment_method, distance_km, fuel_liters, description
         FROM public.transport_expenses
         WHERE user_id = $1 AND expense_date >= $2::date AND expense_date <= $3::date
         ORDER BY expense_date DESC, created_at DESC`,
        [user.id, startDate, endDate]
      );
      const budgetRes = await client.query(
        `SELECT planned_limit FROM public.monthly_budgets
         WHERE user_id = $1 AND month_key = $2 AND category_slug = 'transport'`,
        [user.id, monthKey]
      );

      const items = itemsRes.rows;
      const monthlyTotal = items.reduce((s, r) => s + Number(r.amount), 0);
      const todayStr = new Date().toISOString().slice(0, 10);
      const dailyToday = items
        .filter((r) => r.expense_date === todayStr)
        .reduce((s, r) => s + Number(r.amount), 0);

      let petrolTotal = 0;
      let dieselTotal = 0;
      let maintenanceTotal = 0;
      let totalDistanceKm = 0;
      const byModeMap = new Map<string, number>();
      const dailyMap = new Map<string, number>();
      const weeklyTotals = [0, 0, 0, 0, 0];

      for (const r of items) {
        const amt = Number(r.amount);
        byModeMap.set(r.mode, (byModeMap.get(r.mode) || 0) + amt);
        dailyMap.set(
          r.expense_date,
          (dailyMap.get(r.expense_date) || 0) + amt
        );
        const day = Number(String(r.expense_date).slice(8, 10)) || 1;
        weeklyTotals[Math.min(4, Math.floor((day - 1) / 7))] += amt;

        if (r.expense_subtype === "petrol") petrolTotal += amt;
        if (r.expense_subtype === "diesel") dieselTotal += amt;
        if (r.expense_subtype === "maintenance") maintenanceTotal += amt;
        if (r.distance_km) totalDistanceKm += Number(r.distance_km);
      }

      const transportBudget = Number(budgetRes.rows[0]?.planned_limit || 6000);

      return {
        monthKey,
        items,
        summary: {
          monthlyTotal: Math.round(monthlyTotal),
          dailyToday: Math.round(dailyToday),
          transportBudget: Math.round(transportBudget),
          remainingBudget: Math.round(transportBudget - monthlyTotal),
          petrolTotal: Math.round(petrolTotal),
          dieselTotal: Math.round(dieselTotal),
          maintenanceTotal: Math.round(maintenanceTotal),
          totalDistanceKm: Math.round(totalDistanceKm * 10) / 10,
          costPerKm:
            totalDistanceKm > 0
              ? Number((monthlyTotal / totalDistanceKm).toFixed(2))
              : 0,
        },
        byMode: Array.from(byModeMap.entries()).map(([mode, amount]) => ({
          mode,
          amount: Math.round(amount),
        })),
        dailySeries: Array.from(dailyMap.entries())
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([date, amount]) => ({ date, amount: Math.round(amount) })),
        weeklySeries: weeklyTotals.map((amount, idx) => ({
          week: `Week ${idx + 1}`,
          amount: Math.round(amount),
        })),
      };
    });

    return NextResponse.json(data);
  } catch (err) {
    console.error("Transport GET error:", err);
    return NextResponse.json(
      { error: "Failed to load transport expenses." },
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
    const parsed = transportSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid transport entry" },
        { status: 400 }
      );
    }
    const d = parsed.data;
    const hash = computeDedupHash([
      user.id,
      "transport",
      d.mode,
      d.expenseSubtype,
      d.amount,
      d.expenseDate,
      d.description,
    ]);

    const created = await withUserDb(user.id, async (client) => {
      const txRes = await client.query<{ id: string }>(
        `INSERT INTO public.transactions
           (user_id, category_slug, category_name, transaction_type, payment_method,
            amount, transaction_date, description, source_module, dedup_hash)
         VALUES ($1, 'transport', 'Transport & Fuel', 'expense', $2, $3, $4::date, $5, 'transport', $6)
         ON CONFLICT (user_id, dedup_hash) DO NOTHING
         RETURNING id`,
        [
          user.id,
          d.paymentMethod,
          d.amount,
          d.expenseDate,
          d.description.trim(),
          hash,
        ]
      );
      if (txRes.rows.length === 0) return null;

      const tRes = await client.query(
        `INSERT INTO public.transport_expenses
           (user_id, transaction_id, mode, expense_subtype, amount, expense_date,
            payment_method, distance_km, fuel_liters, description)
         VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8, $9, $10)
         RETURNING *`,
        [
          user.id,
          txRes.rows[0].id,
          d.mode,
          d.expenseSubtype,
          d.amount,
          d.expenseDate,
          d.paymentMethod,
          d.distanceKm ?? null,
          d.fuelLiters ?? null,
          d.description.trim(),
        ]
      );
      return tRes.rows[0];
    });

    if (!created) {
      return NextResponse.json(
        { error: "Duplicate transport expense detected." },
        { status: 409 }
      );
    }
    return NextResponse.json({ item: created }, { status: 201 });
  } catch (err) {
    console.error("Transport POST error:", err);
    return NextResponse.json(
      { error: "Failed to save transport expense." },
      { status: 500 }
    );
  }
}

const updateTransportSchema = z.object({
  id: z.string().uuid("Valid transport expense id is required"),
  mode: z
    .enum(["bus", "train", "auto", "taxi", "uber", "personal_vehicle", "metro", "other"])
    .optional(),
  expenseSubtype: z
    .enum(["fare", "petrol", "diesel", "ev_charging", "maintenance", "parking_toll", "other"])
    .optional(),
  amount: z.coerce.number().positive().optional(),
  expenseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  paymentMethod: z
    .enum(["upi", "cash", "debit_card", "credit_card", "net_banking", "wallet"])
    .optional(),
  distanceKm: z.coerce.number().min(0).nullable().optional(),
  fuelLiters: z.coerce.number().min(0).nullable().optional(),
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
    const parsed = updateTransportSchema.safeParse(candidate);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid transport update" },
        { status: 400 }
      );
    }
    const d = parsed.data;

    const outcome = await withUserDb(user.id, async (client) => {
      const curRes = await client.query<{
        id: string;
        transaction_id: string | null;
        mode: string;
        expense_subtype: string;
        amount: string;
        expense_date: string;
        payment_method: string;
        distance_km: string | null;
        fuel_liters: string | null;
        description: string;
      }>(
        `SELECT id, transaction_id, mode, expense_subtype, amount,
                to_char(expense_date, 'YYYY-MM-DD') AS expense_date,
                payment_method, distance_km, fuel_liters, description
         FROM public.transport_expenses
         WHERE id = $1 AND user_id = $2
         FOR UPDATE`,
        [d.id, user.id]
      );
      if (curRes.rows.length === 0) return { notFound: true as const };
      const cur = curRes.rows[0];

      const nextMode = d.mode ?? cur.mode;
      const nextSubtype = d.expenseSubtype ?? cur.expense_subtype;
      const nextAmount = d.amount ?? Number(cur.amount);
      const nextDate = d.expenseDate ?? cur.expense_date;
      const nextPaymentMethod = d.paymentMethod ?? cur.payment_method;
      const nextDistanceKm =
        d.distanceKm !== undefined
          ? d.distanceKm
          : cur.distance_km !== null
            ? Number(cur.distance_km)
            : null;
      const nextFuelLiters =
        d.fuelLiters !== undefined
          ? d.fuelLiters
          : cur.fuel_liters !== null
            ? Number(cur.fuel_liters)
            : null;
      const nextDescription =
        d.description !== undefined ? d.description.trim() : cur.description;

      const hash = computeDedupHash([
        user.id,
        "transport",
        nextMode,
        nextSubtype,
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
               description = $4, dedup_hash = $5, updated_at = now()
           WHERE id = $6 AND user_id = $7`,
          [nextPaymentMethod, nextAmount, nextDate, nextDescription, hash, cur.transaction_id, user.id]
        );
      }

      const updRes = await client.query(
        `UPDATE public.transport_expenses
         SET mode = $1, expense_subtype = $2, amount = $3, expense_date = $4::date,
             payment_method = $5, distance_km = $6, fuel_liters = $7, description = $8,
             updated_at = now()
         WHERE id = $9 AND user_id = $10
         RETURNING id, transaction_id, mode, expense_subtype, amount,
                   to_char(expense_date, 'YYYY-MM-DD') AS expense_date,
                   payment_method, distance_km, fuel_liters, description, updated_at`,
        [
          nextMode,
          nextSubtype,
          nextAmount,
          nextDate,
          nextPaymentMethod,
          nextDistanceKm,
          nextFuelLiters,
          nextDescription,
          d.id,
          user.id,
        ]
      );
      return { item: updRes.rows[0] };
    });

    if ("notFound" in outcome) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    if ("duplicate" in outcome) {
      return NextResponse.json(
        { error: "Duplicate transport expense detected." },
        { status: 409 }
      );
    }
    return NextResponse.json({ item: outcome.item });
  } catch (err) {
    console.error("Transport PATCH error:", err);
    return NextResponse.json(
      { error: "Failed to update transport expense." },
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
    return NextResponse.json(
      { error: "Missing transport expense id" },
      { status: 400 }
    );
  }
  try {
    const deleted = await withUserDb(user.id, async (client) => {
      const row = await client.query<{ id: string; transaction_id: string | null }>(
        `DELETE FROM public.transport_expenses WHERE id = $1 AND user_id = $2 RETURNING id, transaction_id`,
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
    console.error("Transport DELETE error:", err);
    return NextResponse.json(
      { error: "Failed to delete transport expense." },
      { status: 500 }
    );
  }
}
