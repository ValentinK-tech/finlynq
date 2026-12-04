import { apiHandler } from "@/lib/api-handler";
import { createDefaultDeps, getStatus } from "@/lib/external-import/enable-banking-orchestrator";

export const dynamic = "force-dynamic";

/** GET /api/settings/bank-feeds/enable-banking/status */
export const GET = apiHandler({ auth: "encryption" }, async ({ userId, dek }) =>
  getStatus(createDefaultDeps(userId, dek as Buffer)),
);
