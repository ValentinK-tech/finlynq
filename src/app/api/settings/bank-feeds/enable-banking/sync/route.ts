import { apiHandler } from "@/lib/api-handler";
import { apiError } from "@/lib/api-response";
import {
  createDefaultDeps,
  EnableBankingFlowError,
  sync,
  type AccountChoice,
} from "@/lib/external-import/enable-banking-orchestrator";
import { enableBanking } from "@finlynq/import-connectors";

export const dynamic = "force-dynamic";

/**
 * POST /api/settings/bank-feeds/enable-banking/sync
 *
 * Body (optional): { choices?: Record<externalAccountId, {mode:"existing",accountId} | {mode:"create"}> }.
 * Stages each mapped account's new booked transactions for review at /import/pending,
 * the same as the SimpleFIN sync. Pending transactions are not imported.
 */
export const POST = apiHandler({ auth: "encryption" }, async ({ request, userId, dek }) => {
  let choices: Record<string, AccountChoice> = {};
  let fullHistory = false;
  try {
    const body = await request.json();
    if (body && typeof body.choices === "object" && body.choices !== null) {
      choices = body.choices as Record<string, AccountChoice>;
    }
    fullHistory = body?.fullHistory === true;
  } catch {
    // No body: sync the accounts that are already mapped.
  }

  try {
    return await sync(createDefaultDeps(userId, dek as Buffer), { choices, fullHistory });
  } catch (err) {
    if (err instanceof EnableBankingFlowError) {
      // 409 tells the UI to show "Reconnect your bank"; 400 is a usage error.
      return apiError(err.message, err.needsReconnect ? 409 : 400);
    }
    if (err instanceof enableBanking.EnableBankingApiError) {
      return apiError("The bank service did not answer. Try again.", 502);
    }
    throw err;
  }
});
