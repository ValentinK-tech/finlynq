/**
 * Household contributions against a real database (2026-12-06).
 *
 * A category flagged counts_in_totals = false (a household contribution) is
 * left out of household-wide income and expense reports, but budgets still see
 * it: its budget is spent in the category it sits in.
 *
 * DB-gated (real Postgres): runs only when DATABASE_URL names a *_test database.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import {
  bootstrapTestDb,
  resetTestDb,
  shutdownTestDb,
  createTestUser,
  createAccount,
  createCategory,
  recordTransaction,
} from "./helpers/portfolio-fixtures";
import { db, schema } from "@/db";
import {
  getIncomeExpenseByCategory,
  getSpendingByCategoryAndCurrency,
  getSpendingByCategoryWithReporting,
} from "@/lib/queries";

const DB_URL = process.env.DATABASE_URL || process.env.PF_DATABASE_URL || "";
const HAS_TEST_DB = /\/[^/]*_test([?#]|$)/.test(DB_URL);
const describeDb = HAS_TEST_DB ? describe : describe.skip;

const START = "2026-10-01";
const END = "2026-10-31";

describeDb("household contributions (counts_in_totals)", () => {
  let userId = "";
  let personal = 0;
  let shared = 0;
  let groceries = 0;
  let salary = 0;
  let contributionOut = 0;
  let contributionIn = 0;

  beforeAll(async () => {
    await bootstrapTestDb();
  });

  afterAll(async () => {
    await shutdownTestDb();
  });

  beforeEach(async () => {
    await resetTestDb();
    userId = await createTestUser();
    personal = await createAccount({ userId, name: "Personal", currency: "SEK", group: "Personal" });
    shared = await createAccount({ userId, name: "Shared", currency: "SEK", group: "Shared" });
    groceries = await createCategory({ userId, name: "Groceries", type: "E" });
    salary = await createCategory({ userId, name: "Salary", type: "I" });
    contributionOut = await createCategory({ userId, name: "Household contribution (out)", type: "E" });
    contributionIn = await createCategory({ userId, name: "Household contribution (in)", type: "I" });
    for (const id of [contributionOut, contributionIn]) {
      await db.update(schema.categories).set({ countsInTotals: false }).where(eq(schema.categories.id, id));
    }

    // Personal pays groceries and the contribution; the shared account receives
    // the contribution and pays its own groceries.
    await recordTransaction({ userId, accountId: personal, date: "2026-10-05", categoryId: salary, currency: "SEK", amount: 3000 });
    await recordTransaction({ userId, accountId: personal, date: "2026-10-06", categoryId: groceries, currency: "SEK", amount: -200 });
    await recordTransaction({ userId, accountId: personal, date: "2026-10-07", categoryId: contributionOut, currency: "SEK", amount: -500 });
    await recordTransaction({ userId, accountId: shared, date: "2026-10-07", categoryId: contributionIn, currency: "SEK", amount: 500 });
    await recordTransaction({ userId, accountId: shared, date: "2026-10-08", categoryId: groceries, currency: "SEK", amount: -100 });
  });

  function sumByType(rows: { type: string | null; totalAmount: number }[]) {
    const out: Record<string, number> = {};
    for (const r of rows) {
      const t = r.type ?? "none";
      out[t] = (out[t] ?? 0) + Number(r.totalAmount);
    }
    return out;
  }

  it("household income and expense totals leave the contribution out on both sides", async () => {
    const rows = await getIncomeExpenseByCategory(userId, START, END);
    const totals = sumByType(rows as { type: string | null; totalAmount: number }[]);
    expect(totals.E).toBe(-300); // groceries only: -200 + -100
    expect(totals.I).toBe(3000); // salary only
  });

  it("dashboard spending by category leaves the contribution out", async () => {
    const rows = await getSpendingByCategoryWithReporting(userId, START, END);
    const spent = rows.reduce((s, r) => s + Number(r.totalAmount), 0);
    expect(spent).toBe(-300);
    expect(rows.some((r) => r.categoryId === contributionOut)).toBe(false);
  });

  it("budget spent still counts a contribution category in its own category", async () => {
    // Budgets read this query; a flagged category must still show its spending.
    const rows = await getSpendingByCategoryAndCurrency(userId, START, END);
    const contributionRow = rows.find((r) => r.categoryId === contributionOut);
    expect(contributionRow).toBeDefined();
    expect(Number(contributionRow!.total)).toBe(-500);
  });
});
