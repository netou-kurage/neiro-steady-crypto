/**
 * Sandbox entrypoint for make.fun verification.
 * Runs offline with no secrets; live trading runs elsewhere.
 */
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const botDir: string = process.env.MAKEFUN_BOT_DIR || "/bot";
const outputDir: string = process.env.MAKEFUN_OUTPUT_DIR || "/output";
const srcPath: string = join(botDir, "PREDICTED.json");
const dstPath: string = join(outputDir, "PREDICTED.json");

try {
  mkdirSync(outputDir, { recursive: true });
  copyFileSync(srcPath, dstPath);
} catch (err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`Failed to copy ${srcPath} to ${dstPath}: ${message}`);
  process.exit(1);
}
