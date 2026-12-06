/**
 * New accounts created by a bank sync get a name that is unique for the user. The
 * database refuses a second account with the same name, so the sync must choose another.
 */
import { describe, it, expect } from "vitest";

import { uniqueAccountName } from "@/lib/external-import/enable-banking-orchestrator";

describe("uniqueAccountName", () => {
  it("keeps the bank's default name when nothing uses it", () => {
    expect(uniqueAccountName("SEB 1", ["Savings", "Chequing"])).toBe("SEB 1");
  });

  it("adds a number when the default name is taken", () => {
    expect(uniqueAccountName("SEB 1", ["SEB 1", "Savings"])).toBe("SEB 1 (2)");
  });

  it("skips numbers that are taken too", () => {
    expect(uniqueAccountName("SEB 1", ["SEB 1", "SEB 1 (2)"])).toBe("SEB 1 (3)");
  });

  it("ignores case and surrounding spaces when comparing", () => {
    expect(uniqueAccountName("SEB 1", ["  seb 1 "])).toBe("SEB 1 (2)");
  });
});
