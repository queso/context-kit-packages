// Checked by `tsc`: each @ts-expect-error fails the typecheck if the line under it starts to compile.
import { createFlags } from "../index.js";

const flags = createFlags({
  "mail-sender": { values: ["smtp", "api"], default: "smtp" },
  "new-page": { default: false },
});
export async function check() {
  const backend: "smtp" | "api" = await flags.get("mail-sender", { tenant: "tenant-a" });
  const page: boolean = await flags.get("new-page");
  // @ts-expect-error misspelled flag name
  await flags.get("mail-sendr");
  // @ts-expect-error value outside the list
  if (backend === "apy") return;
  // @ts-expect-error an on/off flag is not text
  if ((await flags.get("new-page")) === "on") return;
  return page;
}
export const handler: (request: Request) => Promise<Response> = flags.browserHandler();
createFlags({ "new-page": { default: false, browser: true, optional: true } });
// @ts-expect-error the default is not in the list, also for a browser flag
createFlags({ "mail-sender": { values: ["smtp", "api"], default: "apy", browser: true } });
// @ts-expect-error browser is true or false
createFlags({ "new-page": { default: false, browser: "yes" } });
// @ts-expect-error the default is not in the list
createFlags({ "mail-sender": { values: ["smtp", "api"], default: "apy" } });
// @ts-expect-error an on/off flag has an on/off default
createFlags({ "new-page": { default: "off" } });
