import { describe, it, expect, vi, beforeEach } from "vitest";

// Household contributions (categories.counts_in_totals = false) must stay out of
// the flow reports' totals. These routes build their SQL with drizzle's eq/and/
// sql helpers, so the check is that the routes ask for countsInTotals = true.

const mockDbChain: Record<string, ReturnType<typeof vi.fn>> = {};
const chainMethods = ["select", "from", "where", "orderBy", "leftJoin", "groupBy"];
for (const m of chainMethods) {
  mockDbChain[m] = vi.fn().mockReturnValue(mockDbChain);
}
mockDbChain.all = vi.fn().mockReturnValue([]);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(mockDbChain as any).then = (resolve: (v: unknown) => unknown) => resolve([]);

vi.mock("@/db", () => ({
  db: new Proxy({}, {
    get: (_t, prop) => mockDbChain[prop as string] ?? vi.fn().mockReturnValue(mockDbChain),
  }),
  schema: {
    transactions: { id: "id", date: "date", amount: "amount", categoryId: "categoryId", currency: "currency", reportingCurrency: "reportingCurrency", reportingAmount: "reportingAmount", userId: "userId" },
    transactionCategoryFlows: { id: "id", date: "date", amount: "amount", categoryId: "categoryId", currency: "currency", reportingCurrency: "reportingCurrency", reportingAmount: "reportingAmount", userId: "userId", isBusiness: "isBusiness", accountId: "accountId" },
    categories: { id: "id", type: "type", group: "group", name: "name", countsInTotals: "countsInTotals" },
  },
}));

vi.mock("@/lib/auth/require-auth", () => ({
  requireAuth: vi.fn(async () => ({ authenticated: true, context: { userId: "default", method: "passphrase" as const, mfaVerified: false, dek: Buffer.alloc(32, 0xaa), sessionId: "test-session-jti" } })),
}));
vi.mock("@/lib/fx-service", () => ({
  getRateMap: vi.fn(async () => new Map([["CAD", 1]])),
  convertWithRateMap: vi.fn((amount: number) => amount),
  getDisplayCurrency: vi.fn(async (_userId: string, override: string | null) => override ?? "CAD"),
}));
const eqMock = vi.fn();
vi.mock("drizzle-orm", () => ({
  eq: (...args: unknown[]) => eqMock(...args),
  and: vi.fn(), gte: vi.fn(), lte: vi.fn(), sql: vi.fn(), inArray: vi.fn(),
}));

import { GET as getTrends } from "@/app/api/reports/trends/route";
import { GET as getYoy } from "@/app/api/reports/yoy/route";
import { createMockRequest } from "../helpers/api-test-utils";

describe("flow reports exclude household contributions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const m of chainMethods) mockDbChain[m]!.mockReturnValue(mockDbChain);
    mockDbChain.all!.mockReturnValue([]);
  });

  it("trends filters flows on categories.countsInTotals = true", async () => {
    await getTrends(createMockRequest("http://localhost:3000/api/reports/trends"));
    expect(eqMock).toHaveBeenCalledWith("countsInTotals", true);
  });

  it("year-over-year filters flows on categories.countsInTotals = true", async () => {
    await getYoy(createMockRequest("http://localhost:3000/api/reports/yoy"));
    expect(eqMock).toHaveBeenCalledWith("countsInTotals", true);
  });
});
