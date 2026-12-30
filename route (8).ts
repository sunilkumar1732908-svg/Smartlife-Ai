import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAuthenticatedUser } from "@/lib/auth";
import { withUserDb } from "@/lib/db";
import { getCurrentMonthKey, getMonthDateRange } from "@/lib/format";

const budgetSchema = z.object({
  monthKey: z.string().regex(/^\d{4}-\d{2}$/),
  categorySlug: z.string().trim().min(2).max(50),
  plannedLimit: z.coerce.number().min(0),
  notes: z.string().max(250).nullable().optional(),
});

const budgetPatchSchema = z.object({
  id: z.string().uuid().optional(),
  monthKey: z.string().regex(/^\d{4}-\d{2}$/).optional(),
  categorySlug: z.string().trim().min(2).max(50).optional(),
  plannedLimit: z.coerce.number().min(0),
  notes: z.string().max(250).nullable().optional(),
});

export async function GET(req: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const monthKey = req.nextUrl.searchParams.get("month") || getCurrentMonthKey();
  if (!/^\d{4}-\d{2}$/.test(monthKey)) {
    return NextResponse.json({ error: "Invalid month format (YYYY-MM)" }, { status: 400 });
  }
  const { startDate, endDate } = getMonthDateRange(monthKey);

  try {
    const data = await withUserDb(user.id, async (client) => {
      const [budgetsRes, catsRes, spentRes] = await Promise.all([
        client.query<{
          id: string;
          month_key: string;
          category_slug: string;
          planned_limit: string;
          source: string;
          notes: string | null;
          updated_at: string;
        }>(
          `SELECT id, month_key, category_slug, planned_limit, source, notes, updated_at
           FROM public.monthly_budgets
           WHERE user_id = $1 AND month_key = $2
           ORDER BY category_slug ASC`,
          [user.id, monthKey]
        ),
        client.query<{ slug: string; name: string; color: string }>(
          `SELECT slug, name, color
           FROM public.expense_categories
           WHERE user_id IS NULL OR user_id = $1
           ORDER BY is_default DESC, name ASC`,
          [user.id]
        ),
        client.query<{ category_slug: string; spent: string }>(
          `SELECT category_slug, COALESCE(SUM(amount), 0) AS spent
           FROM public.transactions
           WHERE user_id = $1 AND transaction_date >= $2::date AND transaction_date <= $3::date
           GROUP BY category_slug`,
          [user.id, startDate, endDate]
        ),
      ]);

      const spentMap = new Map<string, number>();
      for (const r of spentRes.rows) {
        spentMap.set(r.category_slug, Math.round(Number(r.spent)));
      }

      const budgetMap = new Map(budgetsRes.rows.map((b) => [b.category_slug, b]));
      const allSlugs = new Set<string>([
        ...catsRes.rows.map((c) => c.slug),
        ...budgetsRes.rows.map((b) => b.category_slug),
        ...Array.from(spentMap.keys()),
      ]);

      const catMeta = new Map(catsRes.rows.map((c) => [c.slug, c]));
      const categoryAdherence = Array.from(allSlugs).map((slug) => {
        const meta = catMeta.get(slug);
        const budget = budgetMap.get(slug);
        const plannedLimit = budget ? Number(budget.planned_limit) : 0;
        const actualSpent = spentMap.get(slug) || 0;
        const remaining = plannedLimit - actualSpent;
        const utilizationPct =
          plannedLimit > 0
            ? Math.round((actualSpent / plannedLimit) * 100)
            : actualSpent > 0
              ? 100
              : 0;
        return {
          budgetId: budget?.id || null,
          categorySlug: slug,
          categoryName: meta?.name || slug,
          color: meta?.color || "#64748B",
          plannedLimit: Math.round(plannedLimit),
          actualSpent,
          remaining: Math.round(remaining),
          utilizationPct,
          overBudget: plannedLimit > 0 && actualSpent > plannedLimit,
          source: budget?.source || null,
          notes: budget?.notes || null,
        };
      });

      const totalPlannedLimit = budgetsRes.rows.reduce(
        (sum, b) => sum + Number(b.planned_limit),
        0
      );
      const totalActualSpent = Array.from(spentMap.values()).reduce(
        (sum, v) => sum + v,
        0
      );

      return {
        monthKey,
        budgets: budgetsRes.rows,
        categories: catsRes.rows,
        categoryAdherence,
        summary: {
          totalPlannedLimit: Math.round(totalPlannedLimit),
          totalActualSpent: Math.round(totalActualSpent),
          remainingBudget: Math.round(totalPlannedLimit - totalActualSpent),
          overBudgetCount: categoryAdherence.filter((c) => c.overBudget).length,
        },
      };
    });

    return NextResponse.json(data);
  } catch (err) {
    console.error("Budgets GET error:", err);
    return NextResponse.json(
      { error: "Failed to load budgets." },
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
    const parsed = budgetSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid budget entry" },
        { status: 400 }
      );
    }
    const d = parsed.data;
    const saved = await withUserDb(user.id, async (client) => {
      const res = await client.query(
        `INSERT INTO public.monthly_budgets (user_id, month_key, category_slug, planned_limit, source, notes)
         VALUES ($1, $2, $3, $4, 'manual', $5)
         ON CONFLICT (user_id, month_key, category_slug)
         DO UPDATE SET planned_limit = EXCLUDED.planned_limit,
                       source = 'manual',
                       notes = COALESCE(EXCLUDED.notes, monthly_budgets.notes),
                       updated_at = now()
         RETURNING *`,
        [user.id, d.monthKey, d.categorySlug, d.plannedLimit, d.notes ?? null]
      );
      return res.rows[0];
    });
    return NextResponse.json({ budget: saved });
  } catch (err) {
    console.error("Budgets POST error:", err);
    return NextResponse.json(
      { error: "Failed to save budget." },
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
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
    }
    const queryId = req.nextUrl.searchParams.get("id");
    const candidate = queryId && !("id" in body) ? { ...body, id: queryId } : body;
    const parsed = budgetPatchSchema.safeParse(candidate);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid budget update" },
        { status: 400 }
      );
    }
    const d = parsed.data;
    if (!d.id && (!d.monthKey || !d.categorySlug)) {
      return NextResponse.json(
        { error: "Provide budget id or (monthKey and categorySlug)." },
        { status: 400 }
      );
    }

    const updated = await withUserDb(user.id, async (client) => {
      if (d.id) {
        const res = await client.query(
          `UPDATE public.monthly_budgets
           SET planned_limit = $1,
               source = 'manual',
               notes = CASE WHEN $2::boolean THEN $3 ELSE notes END,
               updated_at = now()
           WHERE id = $4 AND user_id = $5
           RETURNING *`,
          [d.plannedLimit, d.notes !== undefined, d.notes ?? null, d.id, user.id]
        );
        return res.rows[0] || null;
      }
      const res = await client.query(
        `UPDATE public.monthly_budgets
         SET planned_limit = $1,
             source = 'manual',
             notes = CASE WHEN $2::boolean THEN $3 ELSE notes END,
             updated_at = now()
         WHERE user_id = $4 AND month_key = $5 AND category_slug = $6
         RETURNING *`,
        [
          d.plannedLimit,
          d.notes !== undefined,
          d.notes ?? null,
          user.id,
          d.monthKey,
          d.categorySlug,
        ]
      );
      return res.rows[0] || null;
    });

    if (!updated) {
      return NextResponse.json({ error: "Budget not found." }, { status: 404 });
    }
    return NextResponse.json({ budget: updated });
  } catch (err) {
    console.error("Budgets PATCH error:", err);
    return NextResponse.json(
      { error: "Failed to update budget." },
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
  const monthKey = req.nextUrl.searchParams.get("month");
  const categorySlug = req.nextUrl.searchParams.get("categorySlug");

  if (!id && (!monthKey || !categorySlug)) {
    return NextResponse.json(
      { error: "Missing budget id or (month and categorySlug)." },
      { status: 400 }
    );
  }

  try {
    const deleted = await withUserDb(user.id, async (client) => {
      if (id) {
        const res = await client.query(
          `DELETE FROM public.monthly_budgets WHERE id = $1 AND user_id = $2 RETURNING id`,
          [id, user.id]
        );
        return res.rows[0] || null;
      }
      const res = await client.query(
        `DELETE FROM public.monthly_budgets
         WHERE user_id = $1 AND month_key = $2 AND category_slug = $3
         RETURNING id`,
        [user.id, monthKey, categorySlug]
      );
      return res.rows[0] || null;
    });
    if (!deleted) {
      return NextResponse.json({ error: "Budget not found." }, { status: 404 });
    }
    return NextResponse.json({ deletedId: deleted.id });
  } catch (err) {
    console.error("Budgets DELETE error:", err);
    return NextResponse.json(
      { error: "Failed to delete budget." },
      { status: 500 }
    );
  }
}
