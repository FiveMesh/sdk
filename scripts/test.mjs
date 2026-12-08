import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { build } from "esbuild";

const outputDirectory = await mkdtemp(
  join(tmpdir(), "fivemesh-sdk-tests-"),
);
const testFiles = (await readdir("tests"))
  .filter((file) => file.endsWith(".test.ts"))
  .sort();

try {
  const outputFiles = [];
  for (const file of testFiles) {
    const outputFile = join(outputDirectory, file.replace(/\.ts$/, ".mjs"));
    await build({
      bundle: true,
      entryPoints: [join("tests", file)],
      format: "esm",
      logLevel: "silent",
      outfile: outputFile,
      platform: "node",
      target: ["node20"],
    });
    outputFiles.push(outputFile);
  }
  const result = spawnSync(process.execPath, ["--test", ...outputFiles], {
    stdio: "inherit",
  });
  process.exitCode = result.status ?? 1;
} finally {
  await rm(outputDirectory, { force: true, recursive: true });
}
