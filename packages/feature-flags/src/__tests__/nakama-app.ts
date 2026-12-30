// A small Nakama module on the package's script, compiled the way a real server is: ES5, one file, no imports.
const flags = FeatureFlags.createFlags({
  "mail-sender": { values: ["smtp", "api"], default: "smtp" },
  "new-page": { default: false },
});
const MAPS: { [id: string]: boolean } = {};
// A list that is only complete once the whole script has loaded, with names nobody types by hand.
const mapFlags = FeatureFlags.createFlags(function () {
  const list: { [name: string]: { default: boolean; optional: true } } = {};
  for (const id of Object.keys(MAPS)) list["map-" + id] = { default: MAPS[id]!, optional: true };
  return list;
});
MAPS.dunes = true;
MAPS.unfinished = false;

function types(nk: nkruntime.Nakama): void {
  const backend: "smtp" | "api" = flags.get(nk, "mail-sender");
  const map: boolean = mapFlags.get(nk, "map-dunes");
  // @ts-expect-error misspelled flag name
  flags.get(nk, "mail-sendr");
  // @ts-expect-error value outside the list
  if (backend === "apy" || map) return;
}
function wrongDefault(): void {
  // @ts-expect-error the default is not in the list
  FeatureFlags.createFlags({ "mail-sender": { values: ["smtp", "api"], default: "apy" } });
  // @ts-expect-error the same in a list that is built later
  FeatureFlags.createFlags(() => ({ "mail-sender": { values: ["smtp", "api"], default: "apy" } }));
}
