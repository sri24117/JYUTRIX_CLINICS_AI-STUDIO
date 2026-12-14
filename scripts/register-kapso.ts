import "dotenv/config";
import { registerKapsoWebhook } from "../src/kapso.js";
import { PUBLIC_URL } from "../src/store.js";

function arg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 ? process.argv[idx + 1] : undefined;
}

const clinicId = arg("--clinic-id");
const numberId = arg("--number-id");
// meta (default): Meta-format payload, recommended for a real clinic number.
// kapso: Kapso event payload, the only kind Kapso sandbox numbers support.
const kind = (arg("--kind") || "meta").toLowerCase();

if (!clinicId || !numberId || (kind !== "meta" && kind !== "kapso")) {
  console.error(
    "Usage: npx tsx scripts/register-kapso.ts --clinic-id <ID> --number-id <NUMBER_ID> [--kind meta|kapso]",
  );
  process.exit(1);
}

const webhookUrl = `${PUBLIC_URL}/webhooks/kapso/${clinicId}`;
console.log(`Registering Kapso ${kind} webhook for clinic #${clinicId}: ${webhookUrl}`);

registerKapsoWebhook(numberId, webhookUrl, kind)
  .then((res) => {
    console.log(`Status: ${res.status}`);
    if (res.webhookId) console.log(`Webhook ID: ${res.webhookId}`);
    if (!res.ok) process.exit(1);
  })
  .catch(() => {
    console.error("Registration failed. Verify the server credentials and Kapso connectivity.");
    process.exit(1);
  });
