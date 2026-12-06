# Enable Banking connector: plan and status

Goal: a live bank feed for European banks (PSD2), using Enable Banking, as an alternative to the SimpleFIN connector.

## Scope

- **Self-hosted, one person's own accounts.** Enable Banking's free tier covers personal use by private individuals. Hosted multi-user use (finlynq.com) is out of scope and would need a commercial agreement.
- **European banks only.** The public pages list 2,700+ banks in 30 European countries. Canadian banks (for example RBC) are not listed. SimpleFIN stays in place for those.

## Verified facts

Sources: Enable Banking's [homepage](https://enablebanking.com/), [terms](https://enablebanking.com/terms), the [API reference](https://enablebanking.com/docs/api/reference), and the code samples at [enablebanking/enablebanking-api-samples](https://github.com/enablebanking/enablebanking-api-samples) (`js_example/`).

- **Auth:** every request carries a JWT signed RS256 with the application's RSA private key. Header `kid` is the application id. Claims: `iss` = `enablebanking.com`, `aud` = `api.enablebanking.com`, `iat`, `exp` (max 24 h). The connector mints a 5-minute token per request.
- **Consent flow:** `POST /auth` (body: `access.valid_until`, `aspsp{name,country}`, `state`, `redirect_url`, `psu_type`) returns a `url`. The user consents at the bank. The redirect carries `code` and `state`. `POST /sessions {code}` returns `session_id` and `accounts`.
- **Reads:** `GET /accounts/{id}/balances`, `GET /accounts/{id}/transactions` (paged via `continuation_key`, filters `date_from`/`date_to`), `GET /aspsps?country=`.
- **Transactions:** `transaction_amount{currency,amount}` (unsigned), `credit_debit_indicator` (CRDT/DBIT), `status` (BOOK, PDNG, HOLD), `booking_date`, `value_date`, `creditor`/`debtor`, `remittance_information`, `entry_reference`, `transaction_id`.
- **Consent length:** the bank sets `maximum_consent_validity`. Nordea's example is 15,552,000 s (180 days). The user must re-consent when it lapses.
- **Pending:** PDNG and HOLD rows are returned. This removes the description-token workaround that SimpleFIN needs for RBC.
- **Dedup:** `entry_reference` is stable per account but not globally unique. Dedup must be account-scoped, the same as SimpleFIN's `fitId`.

## Not verified yet

- **Session `accounts` element type.** The code sample uses `accounts[0]` as the account id in `/accounts/{id}/...`. The reference example shows objects with an IBAN. The client assumes `string[]`. Confirm against the sandbox before relying on it.
- **Exact `/auth` response** beyond `url`, and the consent-expiry error code.
- **Pricing and production approval** for a self-hosted personal app. The terms say production is for personal use and "limited to Linked Accounts", and the app may need manual approval.
- **Rate limits.** The terms mention quotas but publish no numbers.

## Built on this branch (`feat/enable-banking`)

- `packages/import-connectors/src/enable-banking/client.ts`: `EnableBankingClient`, JWT signing, `startAuthorization`, `createSession`, `getSession`, `getBalances`, `iterateTransactions` (follows `continuation_key`), `listAspsps`. No new dependencies.
- `packages/import-connectors/src/enable-banking/transform.ts`: `enableBankingTransactionsToRaw`. Signs amounts, splits posted (BOOK) from pending (PDNG, HOLD), skips malformed rows and counts them.
- `packages/import-connectors/src/enable-banking/index.ts`, plus the `./enable-banking` subpath and the `enableBanking` export.
- Tests: `client.test.ts` (JWT verified with a generated RSA key, request shapes, pagination, error mapping) and `transform.test.ts`. 10 tests, all passing; typecheck clean.

## Built: orchestrator and routes

- `src/lib/external-import/enable-banking-orchestrator.ts`:
  - `startConsent` stores a random 256-bit `state` (encrypted under the user's DEK, 10-minute window) and returns the bank URL.
  - `completeConsent` removes the pending state before checking it (constant-time compare), so a replayed callback cannot complete twice. It then exchanges the code for a session and stores the session encrypted.
  - `sync` maps each bank account to a Finlynq account (saved mapping, then the user's choice, or create), reads transactions from 90 days back on the first sync and from 5 days before the last sync later, and stages booked rows with the shared `writeStagedImport` and `advanceStagedImportByMode` path (`source: 'connector'`, `fileFormatOverride: 'enable-banking'`, fuzzy dedup window 3 days).
  - Pending rows (PDNG, HOLD) are counted but not imported, as with SimpleFIN.
  - A 401/403/404 from the bank marks the connection `needsReconnect` and stops the sync with a clear message. Other per-account failures are isolated and reported generically.
  - Dependencies (storage, API client, ledger) are injected. `createDefaultDeps` wires the real ones.
- Routes under `src/app/api/settings/bank-feeds/enable-banking/`:
  - `consent` (POST, returns the bank URL), `sync` (POST), `status` (GET), and `disconnect` (DELETE) use `apiHandler({ auth: "encryption" })`.
  - `callback` (GET) is a browser redirect. It is on the audit's exempt list with a reason, and it returns to `/settings/bank-feeds?enable-banking=…` with a short result code.
- `.env.example` documents `EB_APPLICATION_ID` and `EB_PRIVATE_KEY_PATH`.
- Tests: `tests/external-import/enable-banking-orchestrator.test.ts` (consent state, replay, expiry, mapping, create, isolation, reconnect, disconnect). Together with the connector tests, 49 tests pass in that directory. `npm run check` passes.

## UI (built)

- `src/components/enable-banking-card.tsx`, rendered on `/settings/bank-feeds` below the SimpleFIN card. Country and bank pickers (`GET .../banks?country=`), "Connect bank" (`POST .../consent`, then the browser goes to the bank), "Sync now", a reconnect notice when `needsReconnect` is set, a result summary, and Disconnect.
- Unmapped bank accounts are listed by label ("<bank> account <n>"), each with a choice: create a new Finlynq account (the default) or link to an existing one. "Import linked accounts" sends the choices to the sync route. The sync result includes `existingAccounts` for the picker.
- Tests: `tests/components/enable-banking-card.test.tsx` (4 tests).

## Remaining work

1. **Sandbox check:** create an application in the control panel and run the consent flow against the Mock ASPSP. Confirm the session `accounts` shape (the client assumes ids), the `/auth` response, and the consent-expired error code.
2. **Sandbox (blocked on a valid consent code):** the consent-to-session exchange returns `WRONG_AUTHORIZATION_CODE` in the sandbox. Enable Banking support is the next step (see the conversation log for the details to send).
3. **Pending charges:** the snapshot table `simplefin_pending_transactions` is SimpleFIN-named. Decide between a `provider` column and a sibling table before showing Enable Banking pending rows.
4. **Docs:** `CHANGELOG.md` is done. Still open: `docs/import-connectors.md`, and the privacy policy (`src/app/privacy/page.tsx`). The policy needs Enable Banking named as a sub-processor (Sections 1, 3 and 5) before a European bank is connected on the managed cloud. It was left out of this work on purpose.
5. **DB-backed test:** the default ledger (`createDefaultLedger`) is not yet covered by a database test. Add one against `finlynq_test`.
6. **Security review:** the `security-reviewer` lane should review the callback, the `state` handling, and the key-loading path before merge.

## Open decisions

- Keep SimpleFIN and Enable Banking side by side (planned), or migrate SimpleFIN users later.
