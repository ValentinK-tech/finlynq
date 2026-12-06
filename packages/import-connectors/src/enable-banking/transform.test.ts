import { describe, expect, it } from "vitest";
import { enableBankingTransactionsToRaw } from "./transform";
import type { EnableBankingTransaction } from "./client";

const OPTS = { accountName: "Nordea Checking", defaultCurrency: "EUR" };

describe("enableBankingTransactionsToRaw", () => {
  it("signs money out negative and money in positive, using the counterparty as payee", () => {
    const txs: EnableBankingTransaction[] = [
      {
        entry_reference: "E-1",
        transaction_amount: { currency: "EUR", amount: "12.50" },
        credit_debit_indicator: "DBIT",
        status: "BOOK",
        booking_date: "2026-03-02",
        creditor: { name: "Coffee Shop" },
        remittance_information: ["Latte", "Table 4"],
      },
      {
        entry_reference: "E-2",
        transaction_amount: { currency: "EUR", amount: "2000.00" },
        credit_debit_indicator: "CRDT",
        status: "BOOK",
        booking_date: "2026-03-01",
        debtor: { name: "Employer Oy" },
      },
    ];
    const { rows, pending, skipped } = enableBankingTransactionsToRaw(txs, OPTS);
    expect(skipped).toBe(0);
    expect(pending).toEqual([]);
    expect(rows).toEqual([
      {
        date: "2026-03-02",
        account: "Nordea Checking",
        amount: -12.5,
        payee: "Coffee Shop",
        currency: "EUR",
        note: "Latte Table 4",
        fitId: "E-1",
      },
      {
        date: "2026-03-01",
        account: "Nordea Checking",
        amount: 2000,
        payee: "Employer Oy",
        currency: "EUR",
        fitId: "E-2",
      },
    ]);
  });

  it("keeps PDNG and HOLD rows out of rows and dates them by value date", () => {
    const { rows, pending } = enableBankingTransactionsToRaw(
      [
        {
          entry_reference: "P-1",
          transaction_amount: { currency: "EUR", amount: "40.00" },
          credit_debit_indicator: "DBIT",
          status: "PDNG",
          value_date: "2026-03-05",
          creditor: { name: "Fuel Stop" },
        },
        {
          transaction_id: "H-1",
          transaction_amount: { currency: "EUR", amount: "5.00" },
          credit_debit_indicator: "DBIT",
          status: "HOLD",
          transaction_date: "2026-03-04",
        },
      ],
      OPTS,
    );
    expect(rows).toEqual([]);
    expect(pending.map((p) => [p.date, p.amount, p.payee, p.fitId])).toEqual([
      ["2026-03-05", -40, "Fuel Stop", "P-1"],
      ["2026-03-04", -5, "", "H-1"],
    ]);
  });

  it("skips rows with no usable amount, direction or date and counts them", () => {
    const { rows, skipped } = enableBankingTransactionsToRaw(
      [
        { transaction_amount: { currency: "EUR", amount: "abc" }, credit_debit_indicator: "DBIT", status: "BOOK", booking_date: "2026-01-01" },
        { transaction_amount: { currency: "EUR", amount: "1" }, credit_debit_indicator: "XXXX" as "CRDT", status: "BOOK", booking_date: "2026-01-01" },
        { transaction_amount: { currency: "EUR", amount: "1" }, credit_debit_indicator: "CRDT", status: "BOOK" },
        { transaction_amount: { currency: "EUR", amount: "1e29" }, credit_debit_indicator: "CRDT", status: "BOOK", booking_date: "2026-01-01" },
      ],
      OPTS,
    );
    expect(rows).toEqual([]);
    expect(skipped).toBe(4);
  });

  it("falls back to remittance text, then the bank code, for the payee, and uses the default currency", () => {
    const { rows } = enableBankingTransactionsToRaw(
      [
        {
          entry_reference: "R-1",
          transaction_amount: { currency: "", amount: "9" },
          credit_debit_indicator: "DBIT",
          status: "BOOK",
          booking_date: "2026-02-10",
          remittance_information: ["Invoice 77"],
        },
        {
          entry_reference: "R-2",
          transaction_amount: { currency: "EUR", amount: "3" },
          credit_debit_indicator: "DBIT",
          status: "BOOK",
          booking_date: "2026-02-11",
          bank_transaction_code: { description: "Card payment" },
        },
      ],
      OPTS,
    );
    expect(rows[0]).toMatchObject({ payee: "Invoice 77", currency: "EUR", amount: -9 });
    expect(rows[1]).toMatchObject({ payee: "Card payment", amount: -3 });
  });

  it("keeps a four-digit merchant category code and drops anything else", () => {
    const { rows } = enableBankingTransactionsToRaw(
      [
        { entry_reference: "M-1", transaction_amount: { currency: "EUR", amount: "1" }, credit_debit_indicator: "DBIT", status: "BOOK", booking_date: "2026-02-01", merchant_category_code: "5511" },
        { entry_reference: "M-2", transaction_amount: { currency: "EUR", amount: "1" }, credit_debit_indicator: "DBIT", status: "BOOK", booking_date: "2026-02-01", merchant_category_code: "55" },
      ],
      OPTS,
    );
    expect(rows[0].merchantCategoryCode).toBe("5511");
    expect(rows[1].merchantCategoryCode).toBeUndefined();
  });
});
