// The images the lab runs when VTA_IMAGE / MEDIATOR_IMAGE are not set: the ones the starter checkout pins (what its
// `npm run images:pull` puts on this machine), so the lab does not ask for images the starter has moved past.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tag = (name, p) => {
  if (!p?.version || !p?.ref) throw new Error(`the starter's pins.json has no ${name} version and ref`);
  return `${name}:${p.version}-${p.ref.slice(0, 8)}`;
};

export function labImages(pins) {
  return { vta: tag("vta", pins?.vti?.vta), mediator: tag("mediator", pins?.messaging?.mediator) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [which, starter] = process.argv.slice(2);
  console.log(labImages(JSON.parse(readFileSync(join(starter, "pins.json"), "utf8")))[which]);
}
