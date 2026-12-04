// Maps Enable Banking transactions to RawTransaction rows.
//
// Sign convention: Finlynq stores money out as negative. Enable Banking sends an
// unsigned amount plus credit_debit_indicator (CRDT = money in, DBIT = money out).
//
// Status: BOOK rows are posted and returned as `rows`. PDNG and HOLD rows are
// still pending and returned separately in `pending`, so callers can keep them out
// of the ledger, as the SimpleFIN connector does.

import type { RawTransaction } from "../types";
import { isReasonableAmount } from "../types";
import type { EnableBankingTransaction } from "./client";

export interface EnableBankingTransformOptions {
  /** Finlynq account name the rows belong to (RawTransaction.account). */
  accountName: string;
  /** Used when a transaction has no currency. */
  defaultCurrency: string;
}

export interface EnableBankingTransformResult {
  rows: RawTransaction[];
  pending: RawTransaction[];
  /** Rows dropped because a field was missing or malformed. Counts only, no bank text. */
  skipped: number;
}

const PENDING_STATUSES = new Set(["PDNG", "HOLD"]);

export function enableBankingTransactionsToRaw(
  txs: EnableBankingTransaction[],
  opts: EnableBankingTransformOptions,
): EnableBankingTransformResult {
  const rows: RawTransaction[] = [];
  const pending: RawTransaction[] = [];
  let skipped = 0;

  for (const tx of txs) {
    const row = toRaw(tx, opts);
    if (!row) {
      skipped++;
      continue;
    }
    (PENDING_STATUSES.has(tx.status) ? pending : rows).push(row.value);
  }
  return { rows, pending, skipped };
}

function toRaw(
  tx: EnableBankingTransaction,
  opts: EnableBankingTransformOptions,
): { value: RawTransaction } | null {
  const magnitude = Number(tx.transaction_amount?.amount);
  if (!Number.isFinite(magnitude)) return null;

  const outgoing = tx.credit_debit_indicator === "DBIT";
  if (!outgoing && tx.credit_debit_indicator !== "CRDT") return null;
  const amount = outgoing ? -Math.abs(magnitude) : Math.abs(magnitude);
  if (!isReasonableAmount(amount)) return null;

  // Posted rows use the booking date. Pending rows have none, so fall back to the
  // value or transaction date.
  const date = isoDate(tx.booking_date) ?? isoDate(tx.value_date) ?? isoDate(tx.transaction_date);
  if (!date) return null;

  const remittance = (tx.remittance_information ?? []).map((s) => s.trim()).filter(Boolean);
  // The counterparty: the creditor for money out, the debtor for money in.
  const counterparty = outgoing ? tx.creditor?.name : tx.debtor?.name;
  const payee =
    (counterparty ?? "").trim() ||
    remittance[0] ||
    tx.bank_transaction_code?.description?.trim() ||
    "";

  const row: RawTransaction = {
    date,
    account: opts.accountName,
    amount,
    payee,
    currency: tx.transaction_amount.currency || opts.defaultCurrency,
  };
  const note = remittance.join(" ");
  if (note && note !== payee) row.note = note;
  // Account-scoped id. entry_reference is stable per account but not globally
  // unique, so the import never dedups across accounts on it.
  const fitId = tx.entry_reference || tx.transaction_id;
  if (fitId) row.fitId = String(fitId);
  if (tx.merchant_category_code && /^\d{4}$/.test(tx.merchant_category_code)) {
    row.merchantCategoryCode = tx.merchant_category_code;
  }
  return { value: row };
}

function isoDate(value: string | undefined): string | null {
  if (!value) return null;
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}
