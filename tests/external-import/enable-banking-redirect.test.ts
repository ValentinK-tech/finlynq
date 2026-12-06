/**
 * The redirect address sent to the bank must be the public one. Behind a tunnel the
 * request origin is the local address, so PF_PUBLIC_URL wins when it is set.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("@/db", () => ({ db: {}, schema: { enableBankingOperatorConfig: {} } }));

import { bankRedirectUri, OperatorConfigError, publicOrigin } from "@/lib/external-import/enable-banking-config";

const CALLBACK = "/api/settings/bank-feeds/enable-banking/callback";

describe("bankRedirectUri", () => {
  it("uses PF_PUBLIC_URL instead of the local request origin", () => {
    expect(
      bankRedirectUri("https://localhost:3000", { PF_PUBLIC_URL: "https://finlynq.example.com" }),
    ).toBe(`https://finlynq.example.com${CALLBACK}`);
  });

  it("drops any path or trailing slash in PF_PUBLIC_URL", () => {
    expect(bankRedirectUri("http://x", { PF_PUBLIC_URL: " https://finlynq.example.com/app/ " })).toBe(
      `https://finlynq.example.com${CALLBACK}`,
    );
  });

  it("falls back to the request origin when PF_PUBLIC_URL is not set", () => {
    expect(bankRedirectUri("http://localhost:3000", {})).toBe(`http://localhost:3000${CALLBACK}`);
    expect(bankRedirectUri("http://localhost:3000", { PF_PUBLIC_URL: "   " })).toBe(`http://localhost:3000${CALLBACK}`);
  });

  it("refuses a PF_PUBLIC_URL that is not a full address, and says what to set", () => {
    expect(() => bankRedirectUri("http://localhost:3000", { PF_PUBLIC_URL: "finlynq.example.com" })).toThrow(
      OperatorConfigError,
    );
    expect(() => bankRedirectUri("http://localhost:3000", { PF_PUBLIC_URL: "finlynq.example.com" })).toThrow(
      /PF_PUBLIC_URL/,
    );
  });
});

describe("publicOrigin", () => {
  it("returns the configured public origin for the settings redirect", () => {
    expect(publicOrigin("https://localhost:3000", { PF_PUBLIC_URL: "https://finlynq.example.com/" })).toBe(
      "https://finlynq.example.com",
    );
  });

  it("returns the request origin when nothing is configured", () => {
    expect(publicOrigin("http://localhost:3000", {})).toBe("http://localhost:3000");
  });
});
