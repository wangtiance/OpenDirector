import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const groups = (process.env.TARGETED_BROWSER ?? "").trim().split(/\s+/).filter(Boolean);
const { scripts } = JSON.parse(readFileSync("tests/browser/manifest.json", "utf8"));
for (const group of groups) {
  assert.ok(scripts.some((entry) => entry.prGate === group), `Unknown targeted browser group: ${group}`);
}
for (const { file, args = [], prGate } of scripts) {
  if (!groups.includes(prGate)) continue;
  console.log(`=== Targeted browser [${prGate}]: ${file} ===`);
  const result = spawnSync(process.execPath, [`tests/browser/${file}`, ...args], {
    stdio: "inherit",
  });
  if (result.status !== 0) {
    console.error(`FAIL ${file}: ${result.error ?? result.signal ?? result.status}`);
    process.exitCode = 1;
  } else {
    console.log(`PASS ${file}`);
  }
}
