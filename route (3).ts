import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAuthenticatedUser } from "@/lib/auth";
import { withUserDb } from "@/lib/db";
import { computeDedupHash, getMonthDateRange } from "@/lib/format";

const CATEGORY_NAME_MAP: Record<string, string> = {
  food: "Food & Dining",
  transport: "Transport & Fuel",
  shopping: "Online Shopping",
  electricity: "Electricity & Utilities",
  mobile_recharge: "Mobile Recharge",
  internet: "Internet & Broadband",
  rent: "Rent & Housing",
  subscriptions: "Subscriptions & OTT",
  health: "Healthcare & Pharmacy",
  other: "Other Expenses",
};

const createTxSchema = z
  .object({
    categorySlug: z.string().min(2).max(50),
    transactionType: z
      .enum(["expense", "bill", "subscription", "shopping", "other"])
      .default("expense"),
    paymentMethod: z.enum([
      "upi",
      "cash",
      "debit_card",
      "credit_card",
      "net_banking",
      "wallet",
    ]),
    amount: z.coerce.number().positive("Amount must be positive"),
    transactionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    description: z.string().min(2).max(200),
    merchant: z.string().max(100).optional(),
    isRecurring: z.boolean().default(false),
    recurrenceInterval: z.enum(["weekly", "monthly", "yearly"]).optional(),
  })
  .strict();

export async function GET(req: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const monthKey = req.nextUrl.searchParams.get("month");
  const category = req.nextUrl.searchParams.get("category");
  const paymentMethod = req.nextUrl.searchParams.get("paymentMethod");

  try {
    const transactions = await withUserDb(user.id, async (client) => {
      const conditions = ["user_id = $1"];
      const params: unknown[] = [user.id];

      if (monthKey && /^\d{4}-\d{2}$/.test(monthKey)) {
        const { startDate, endDate } = getMonthDateRange(monthKey);
        params.push(startDate, endDate);
        conditions.push(
          `transaction_date >= $${params.length - 1}::date AND transaction_date <= $${params.length}::date`
        );
      }
      if (category && category !== "all") {
        params.push(category);
        conditions.push(`category_slug = $${params.length}`);
      }
      if (paymentMethod && paymentMethod !== "all") {
        params.push(paymentMethod);
        conditions.push(`payment_method = $${params.length}`);
      }

      const res = await client.query(
        `SELECT id, category_slug, category_name, transaction_type, payment_method,
                amount, to_char(transaction_date, 'YYYY-MM-DD') AS transaction_date,
                description, merchant, is_recurring, recurrence_interval, source_module, created_at
         FROM public.transactions
         WHERE ${conditions.join(" AND ")}
         ORDER BY transaction_date DESC, created_at DESC
         LIMIT 200`,
        params
      );
      return res.rows;
    });

    return NextResponse.json({ transactions });
  } catch (err) {
    console.error("Transactions GET error:", err);
    return NextResponse.json(
      { error: "Failed to load transactions." },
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
    // Explicitly reject sensitive card/UPI credentials if ever sent
    for (const forbidden of ["cvv", "pin", "upiPin", "cardNumber", "password"]) {
      if (forbidden in body) {
        return NextResponse.json(
          { error: "Sensitive payment credentials (PIN/CVV/card numbers) are strictly prohibited." },
          { status: 400 }
        );
      }
    }

    const parsed = createTxSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid transaction input" },
        { status: 400 }
      );
    }
    const d = parsed.data;
    const categoryName =
      CATEGORY_NAME_MAP[d.categorySlug] || d.categorySlug;
    const dedupHash = computeDedupHash([
      user.id,
      d.categorySlug,
      d.paymentMethod,
      d.amount,
      d.transactionDate,
      d.description,
    ]);

    const created = await withUserDb(user.id, async (client) => {
      const res = await client.query(
        `INSERT INTO public.transactions
           (user_id, category_slug, category_name, transaction_type, payment_method,
            amount, transaction_date, description, merchant, is_recurring,
            recurrence_interval, source_module, dedup_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8, $9, $10, $11, 'general', $12)
         ON CONFLICT (user_id, dedup_hash) DO NOTHING
         RETURNING id, category_slug, category_name, transaction_type, payment_method,
                   amount, to_char(transaction_date, 'YYYY-MM-DD') AS transaction_date,
                   description, merchant, is_recurring, recurrence_interval, source_module`,
        [
          user.id,
          d.categorySlug,
          categoryName,
          d.transactionType,
          d.paymentMethod,
          d.amount,
          d.transactionDate,
          d.description.trim(),
          d.merchant?.trim() || null,
          d.isRecurring,
          d.isRecurring ? d.recurrenceInterval || "monthly" : null,
          dedupHash,
        ]
      );
      return res.rows[0] || null;
    });

    if (!created) {
      return NextResponse.json(
        { error: "Duplicate transaction detected (same date, amount, method, and description)." },
        { status: 409 }
      );
    }

    return NextResponse.json({ transaction: created }, { status: 201 });
  } catch (err) {
    console.error("Transactions POST error:", err);
    return NextResponse.json(
      { error: "Failed to create transaction." },
      { status: 500 }
    );
  }
}

const updateTxSchema = z
  .object({
    id: z.string().uuid("Valid transaction id is required"),
    categorySlug: z.string().min(2).max(50).optional(),
    transactionType: z
      .enum(["expense", "bill", "subscription", "shopping", "other"])
      .optional(),
    paymentMethod: z
      .enum(["upi", "cash", "debit_card", "credit_card", "net_banking", "wallet"])
      .optional(),
    amount: z.coerce.number().positive("Amount must be positive").optional(),
    transactionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    description: z.string().min(2).max(200).optional(),
    merchant: z.string().max(100).nullable().optional(),
    isRecurring: z.boolean().optional(),
    recurrenceInterval: z.enum(["weekly", "monthly", "yearly"]).nullable().optional(),
  })
  .strict();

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
    for (const forbidden of ["cvv", "pin", "upiPin", "cardNumber", "password"]) {
      if (forbidden in rawBody) {
        return NextResponse.json(
          { error: "Sensitive payment credentials (PIN/CVV/card numbers) are strictly prohibited." },
          { status: 400 }
        );
      }
    }

    const queryId = req.nextUrl.searchParams.get("id");
    const candidate = queryId && !("id" in rawBody) ? { ...rawBody, id: queryId } : rawBody;
    const parsed = updateTxSchema.safeParse(candidate);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid transaction update input" },
        { status: 400 }
      );
    }

    const d = parsed.data;
    if (
      d.categorySlug === undefined &&
      d.transactionType === undefined &&
      d.paymentMethod === undefined &&
      d.amount === undefined &&
      d.transactionDate === undefined &&
      d.description === undefined &&
      d.merchant === undefined &&
      d.isRecurring === undefined &&
      d.recurrenceInterval === undefined
    ) {
      return NextResponse.json(
        { error: "No editable fields provided." },
        { status: 400 }
      );
    }

    const outcome = await withUserDb(user.id, async (client) => {
      const existingRes = await client.query<{
        id: string;
        category_slug: string;
        category_name: string;
        transaction_type: string;
        payment_method: string;
        amount: string;
        transaction_date: string;
        description: string;
        merchant: string | null;
        is_recurring: boolean;
        recurrence_interval: string | null;
        source_module: string;
      }>(
        `SELECT id, category_slug, category_name, transaction_type, payment_method,
                amount, to_char(transaction_date, 'YYYY-MM-DD') AS transaction_date,
                description, merchant, is_recurring, recurrence_interval, source_module
         FROM public.transactions
         WHERE id = $1 AND user_id = $2
         FOR UPDATE`,
        [d.id, user.id]
      );
      if (existingRes.rows.length === 0) return { notFound: true as const };
      const cur = existingRes.rows[0];

      const nextCategorySlug = d.categorySlug ?? cur.category_slug;
      const nextCategoryName =
        d.categorySlug !== undefined
          ? CATEGORY_NAME_MAP[d.categorySlug] || d.categorySlug
          : cur.category_name;
      const nextType = d.transactionType ?? cur.transaction_type;
      const nextPaymentMethod = d.paymentMethod ?? cur.payment_method;
      const nextAmount = d.amount ?? Number(cur.amount);
      const nextDate = d.transactionDate ?? cur.transaction_date;
      const nextDescription =
        d.description !== undefined ? d.description.trim() : cur.description;
      const nextMerchant =
        d.merchant !== undefined ? d.merchant?.trim() || null : cur.merchant;
      const nextRecurring = d.isRecurring ?? cur.is_recurring;
      const nextRecurrenceInterval = nextRecurring
        ? (d.recurrenceInterval !== undefined
            ? d.recurrenceInterval
            : cur.recurrence_interval) || "monthly"
        : null;

      const dedupHash = computeDedupHash([
        user.id,
        nextCategorySlug,
        nextPaymentMethod,
        nextAmount,
        nextDate,
        nextDescription,
      ]);

      const dupCheck = await client.query<{ id: string }>(
        `SELECT id FROM public.transactions WHERE user_id = $1 AND dedup_hash = $2 AND id <> $3`,
        [user.id, dedupHash, d.id]
      );
      if (dupCheck.rows.length > 0) {
        return { duplicate: true as const };
      }

      const updRes = await client.query(
        `UPDATE public.transactions
         SET category_slug = $1,
             category_name = $2,
             transaction_type = $3,
             payment_method = $4,
             amount = $5,
             transaction_date = $6::date,
             description = $7,
             merchant = $8,
             is_recurring = $9,
             recurrence_interval = $10,
             dedup_hash = $11,
             updated_at = now()
         WHERE id = $12 AND user_id = $13
         RETURNING id, category_slug, category_name, transaction_type, payment_method,
                   amount, to_char(transaction_date, 'YYYY-MM-DD') AS transaction_date,
                   description, merchant, is_recurring, recurrence_interval, source_module, updated_at`,
        [
          nextCategorySlug,
          nextCategoryName,
          nextType,
          nextPaymentMethod,
          nextAmount,
          nextDate,
          nextDescription,
          nextMerchant,
          nextRecurring,
          nextRecurrenceInterval,
          dedupHash,
          d.id,
          user.id,
        ]
      );

      if (cur.source_module === "food") {
        await client.query(
          `UPDATE public.food_expenses
           SET amount = $1, expense_date = $2::date, payment_method = $3,
               description = $4, vendor = $5, updated_at = now()
           WHERE transaction_id = $6 AND user_id = $7`,
          [nextAmount, nextDate, nextPaymentMethod, nextDescription, nextMerchant, d.id, user.id]
        );
      } else if (cur.source_module === "transport") {
        await client.query(
          `UPDATE public.transport_expenses
           SET amount = $1, expense_date = $2::date, payment_method = $3,
               description = $4, updated_at = now()
           WHERE transaction_id = $5 AND user_id = $6`,
          [nextAmount, nextDate, nextPaymentMethod, nextDescription, d.id, user.id]
        );
      }

      return { transaction: updRes.rows[0] };
    });

    if ("notFound" in outcome) {
      return NextResponse.json({ error: "Transaction not found." }, { status: 404 });
    }
    if ("duplicate" in outcome) {
      return NextResponse.json(
        { error: "Another transaction already matches these updated details." },
        { status: 409 }
      );
    }

    return NextResponse.json({ transaction: outcome.transaction });
  } catch (err) {
    console.error("Transactions PATCH error:", err);
    return NextResponse.json(
      { error: "Failed to update transaction." },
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
    return NextResponse.json({ error: "Missing transaction id" }, { status: 400 });
  }
  try {
    const deleted = await withUserDb(user.id, async (client) => {
      const res = await client.query(
        `DELETE FROM public.transactions WHERE id = $1 AND user_id = $2 RETURNING id`,
        [id, user.id]
      );
      return res.rows[0] || null;
    });
    if (!deleted) {
      return NextResponse.json(
        { error: "Transaction not found." },
        { status: 404 }
      );
    }
    return NextResponse.json({ deletedId: deleted.id });
  } catch (err) {
    console.error("Transactions DELETE error:", err);
    return NextResponse.json(
      { error: "Failed to delete transaction." },
      { status: 500 }
    );
  }
}
