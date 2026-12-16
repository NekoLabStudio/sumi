import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Writes a copy of the project's wrangler.jsonc without the R2 binding, for
 * accounts that haven't activated R2 yet. The copy sits next to the original
 * because Wrangler resolves `main`, `.dev.vars` and its state folder relative
 * to the config file. Returns the copy's path; the caller deletes it.
 */
export async function writeDeployConfigWithoutR2(projectDir: string): Promise<string> {
  const rawConfig = await readFile(join(projectDir, "wrangler.jsonc"), "utf8");
  const parsed = JSON.parse(rawConfig.replace(/^\s*\/\/.*$/gm, "")) as Record<string, unknown>;
  delete parsed.r2_buckets;
  const configPath = join(projectDir, `.sumi-wrangler-${Date.now()}.json`);
  await writeFile(configPath, JSON.stringify(parsed, null, 2), "utf8");
  return configPath;
}
