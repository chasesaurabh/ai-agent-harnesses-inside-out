import { runLibraryWorkshop } from "./library.ts";
import { runPolicyWorkshop } from "./policy.ts";
import { runDeliveryWorkshop } from "./delivery.ts";
import { audit, rehearse } from "./cutover.ts";

const workshops = {
  library: runLibraryWorkshop,
  policy: runPolicyWorkshop,
  delivery: runDeliveryWorkshop,
  cutover: () => ({
    copy: audit("copy"), catalogue: audit("catalogue"),
    recorded: audit("recorded"), rehearsal: rehearse()
  })
};
const name = process.argv[2];
if (Object.hasOwn(workshops, name)) {
  const result = await workshops[name as keyof typeof workshops]();
  console.log(JSON.stringify(result, null, 2));
} else {
  console.error("Choose a workshop: library, policy, delivery or cutover.");
  process.exitCode = 2;
}
