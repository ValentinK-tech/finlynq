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

## Remaining work

1. **Sandbox spike:** create an application in the Enable Banking control panel, call the Mock ASPSP, and confirm the session `accounts` shape and the consent response.
2. **Orchestrator** (`src/lib/external-import/enable-banking-orchestrator.ts`): start consent with a random `state` stored server-side and checked on the callback (CSRF). Store the session id under the user's DEK, in a credential slot like `connector:enable-banking`. Map each bank account to a Finlynq account, reusing the SimpleFIN account-mapping flow. Stage rows through the existing `writeStagedImport` pipeline.
3. **Routes:** `POST /api/settings/bank-feeds/enable-banking/start` (returns the bank URL), `GET .../callback` (validates `state`, exchanges `code`, redirects to settings), `POST .../sync`, `GET .../status`, `DELETE .../disconnect`. Use `apiHandler` with `requireEncryption`, and add the new routes to the api-handler baseline only if they can't use it.
4. **Expiry handling:** when a session reports expired or revoked, show "Re-connect your bank" in the UI. Do not retry silently.
5. **UI:** a bank picker (`GET /aspsps?country=`) on the bank-feeds settings page, next to SimpleFIN.
6. **Pending charges:** the snapshot table `simplefin_pending_transactions` is SimpleFIN-named. Either add a `provider` column or create a sibling table. Decide before writing the orchestrator.
7. **Configuration:** `EB_APPLICATION_ID` and `EB_PRIVATE_KEY_PATH` (or `EB_PRIVATE_KEY`) in `.env.example`. The key is an operator secret: it must never reach the client, logs or the database. The per-user session id is stored encrypted.
8. **Docs:** `docs/import-connectors.md`, `CHANGELOG.md`, and a note in the privacy policy that bank data passes through Enable Banking when this connector is used.
9. **Security review:** the `security-reviewer` lane must review the callback, `state` handling, and the key-loading path before merge.

## Open decisions

- Keep SimpleFIN and Enable Banking side by side (planned), or migrate SimpleFIN users later.
- Whether the pending-charges table is generalized now or after the orchestrator lands.
