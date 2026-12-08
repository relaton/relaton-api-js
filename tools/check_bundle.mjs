import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const LEGAL_COMMENTS_HEADER = "/*! Bundled license information:";

function checkAsModule(file) {
  const checkDir = mkdtempSync(join(tmpdir(), "check-bundle-module-"));
  const moduleCopy = join(checkDir, "bundle.mjs");
  try {
    copyFileSync(file, moduleCopy);
    return spawnSync(process.execPath, ["--check", moduleCopy], { encoding: "utf8" });
  } finally {
    rmSync(checkDir, { recursive: true, force: true });
  }
}

function syntaxErrorOf(file) {
  const check = checkAsModule(file);
  if (check.status === 0) return null;
  const location = check.stderr.match(/:(\d+)\s*\n/);
  const line = location ? Number(location[1]) : 0;
  const sourceLines = readFileSync(file, "utf8").split("\n");
  const legalCommentsLine = sourceLines.indexOf(LEGAL_COMMENTS_HEADER) + 1;
  return {
    file,
    line,
    sourceLine: sourceLines[line - 1] ?? "",
    message: check.stderr.match(/^\w*Error: .*$/m)?.[0] ?? check.stderr.trim(),
    isInLegalComments: legalCommentsLine > 0 && line > legalCommentsLine,
  };
}

export function bundleFiles(bundleDir) {
  return readdirSync(bundleDir, { recursive: true })
    .filter((name) => /\.m?js$/.test(name))
    .map((name) => join(bundleDir, name));
}

export function bundleSyntaxErrors(bundleDir) {
  return bundleFiles(bundleDir).map(syntaxErrorOf).filter(Boolean);
}

export function describeSyntaxError(error) {
  const report = [`${error.file}:${error.line}: ${error.message}`, `  ${error.sourceLine.trim()}`];
  if (error.isInLegalComments) {
    report.push(
      "  The error is in the bundled license comments. A //! comment in a dependency contains */,",
      "  and esbuild copies it into one /*! ... */ block, which then ends too early.",
    );
  }
  return report.join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const bundleDir = process.argv[2];
  if (!bundleDir) {
    console.error("usage: node tools/check_bundle.mjs <bundle-dir>");
    process.exit(2);
  }
  if (bundleFiles(bundleDir).length === 0) {
    console.error(`${bundleDir}: no .js or .mjs file to check`);
    process.exit(1);
  }
  const errors = bundleSyntaxErrors(bundleDir);
  for (const error of errors) console.error(describeSyntaxError(error));
  if (errors.length > 0) process.exit(1);
  console.log(`${bundleDir}: the bundle parses`);
}
