// Enable Banking connector: live bank feed for European banks (PSD2).
// Scope: self-hosted, one person's own accounts. Enable Banking's free tier is for
// personal use of private individuals; see docs/enable-banking-plan.md.
//
// Usage:
//   import { enableBanking } from "@finlynq/import-connectors";
//   const client = new enableBanking.EnableBankingClient({ applicationId, privateKeyPem });
//   const { url } = await client.startAuthorization({ ... });   // send the user to url
//   const session = await client.createSession(code);           // on the redirect back
//   for await (const page of client.iterateTransactions(session.accounts[0])) { ... }
//   const { rows, pending } = enableBankingTransactionsToRaw(txs, { accountName, defaultCurrency });

import type { ConnectorMetadata } from "../types";

export const metadata: ConnectorMetadata = {
  id: "enable-banking",
  displayName: "Enable Banking",
  homepage: "https://enablebanking.com",
  // The app's RSA key and id are operator secrets set in the server environment.
  // Per-user consent sessions are stored encrypted under the user's DEK.
  credentialFields: [],
  rateLimit: { requestsPerSecond: 2 },
};

export {
  EnableBankingClient,
  EnableBankingApiError,
  ENABLE_BANKING_BASE_URL,
  signEnableBankingJwt,
  type EnableBankingAspsp,
  type EnableBankingBalance,
  type EnableBankingClientOptions,
  type EnableBankingSession,
  type EnableBankingTransaction,
  type StartAuthorizationOptions,
  type TransactionsPage,
} from "./client";

export {
  enableBankingTransactionsToRaw,
  type EnableBankingTransformOptions,
  type EnableBankingTransformResult,
} from "./transform";
