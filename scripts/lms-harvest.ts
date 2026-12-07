import "dotenv/config";
import { harvestSlice } from "@/lib/lms/harvest-run";

/**
 * Harvest the LMS catalog and curricula into our tables, using the saved
 * student logins. Needs CREDENTIAL_KEY and DATABASE_URL, and at least one
 * seeded lms_accounts row (scripts/lms-seed.ts). Pass a smaller ceiling while
 * testing: LMS_HARVEST_MAX=200 npx tsx scripts/lms-harvest.ts
 */
async function main() {
  const maxId = Number(process.env.LMS_HARVEST_MAX) || undefined;
  // The same slices the weekly job runs, back to back (a slice that finds another running waits for it).
  for (let start = true; ; ) {
    const result = await harvestSlice({ start, ...(maxId ? { maxId } : {}) });
    if ("error" in result) throw new Error(result.error);
    if (result.busy) {
      await new Promise((r) => setTimeout(r, 30_000));
      continue;
    }
    start = false;
    console.log(result.done ? "Harvested" : "Slice", result);
    if (result.done) break;
  }
  process.exit(0);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
