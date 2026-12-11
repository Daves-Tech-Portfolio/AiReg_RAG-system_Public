import { readFile } from "node:fs/promises";
import { parseOriginalSnapshot } from "../lib/candidate-manifest.mjs";

const [manifestPath, snapshotPath, ...extra] = process.argv.slice(2);
if (!manifestPath || !snapshotPath || extra.length) {
  console.error("Usage: node parse-snapshot.mjs <manifest.json> <snapshot.xhtml>");
  process.exitCode = 2;
} else {
  try {
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const snapshot = await readFile(snapshotPath);
    console.log(JSON.stringify(parseOriginalSnapshot(snapshot, manifest), null, 2));
  } catch (error) {
    console.error(`Snapshot extraction failed: ${error.message}`);
    process.exitCode = 1;
  }
}
