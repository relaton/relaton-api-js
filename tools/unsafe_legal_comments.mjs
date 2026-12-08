import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const UNSAFE_LEGAL_COMMENT_LINE = /^([ \t]*)\/\/!(.*\*\/.*)$/gm;

export function demoteUnsafeLegalComments(source) {
  return source.replace(UNSAFE_LEGAL_COMMENT_LINE, "$1//$2");
}

export function demoteUnsafeLegalCommentsIn(directory) {
  const rewrittenFiles = [];
  const scripts = readdirSync(directory, { recursive: true }).filter((name) => /\.[cm]?js$/.test(name));
  for (const name of scripts) {
    const file = join(directory, name);
    const source = readFileSync(file, "utf8");
    const demoted = demoteUnsafeLegalComments(source);
    if (demoted === source) continue;
    writeFileSync(file, demoted);
    rewrittenFiles.push(file);
  }
  return rewrittenFiles;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const directories = process.argv.slice(2);
  if (directories.length === 0) {
    console.error("usage: node tools/unsafe_legal_comments.mjs <directory>...");
    process.exit(2);
  }
  for (const directory of directories) {
    const rewrittenFiles = demoteUnsafeLegalCommentsIn(directory);
    console.log(`${directory}: demoted the unsafe //! comments in ${rewrittenFiles.length} file(s)`);
  }
}
