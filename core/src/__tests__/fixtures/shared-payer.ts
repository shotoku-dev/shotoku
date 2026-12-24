// One agent process for the cross-process test: pays the same supplier
// `count` times at once and prints the statuses it got, as JSON.
import { authorize } from "../../authorize.js";

const [policyPath, ledgerPath, actor, count] = process.argv.slice(2);
const statuses = await Promise.all(
  Array.from({ length: Number(count) }, () =>
    authorize(
      {
        actor: actor!,
        action: "purchase",
        resource: "demo-bank__pay_invoice",
        amount: 1900,
        currency: "EUR",
        recipient: "V-STEEL",
      },
      { policyPath: policyPath!, ledgerPath: ledgerPath! },
    ).then((response) => response.status),
  ),
);
process.stdout.write(JSON.stringify(statuses));
