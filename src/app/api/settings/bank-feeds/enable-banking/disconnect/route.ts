import { apiHandler } from "@/lib/api-handler";
import { createDefaultDeps, disconnect } from "@/lib/external-import/enable-banking-orchestrator";

export const dynamic = "force-dynamic";

/**
 * DELETE /api/settings/bank-feeds/enable-banking/disconnect
 * Removes the stored bank session and account mapping. Imported transactions stay.
 */
export const DELETE = apiHandler({ auth: "encryption" }, async ({ userId, dek }) => {
  await disconnect(createDefaultDeps(userId, dek as Buffer));
  return { connected: false };
});
