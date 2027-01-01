#!/usr/bin/env node
// Refuse a SQL file carrying a raw NUL byte before it is handed to
// `wrangler d1 execute --remote --file` (relaton-api-js#155, #313).
//
// A raw 0x00 byte in a SQL literal truncates wrangler's D1 import stream:
// the statements after it are parsed client-side, never executed, wrangler
// prints "Warning: leftover buffer from sql.ingest" and exits 0. The dump
// CLI already throws on a NUL in a rendered statement (renderSqlStatement)
// and sqliteLiteral strips NUL bytes from binds; this is the import-side
// check for every --file leg, including files from other producers
// (ingest-markers.sql) and any future one.
//
// Usage: node tools/sql_file_guard.mjs <file.sql> [...]
// Exits 1 on the first file with a raw NUL byte, naming the line.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * The 1-based line number of the first raw NUL byte in a SQL buffer, or
 * null when there is none.
 * @param {Uint8Array} buffer
 * @returns {number | null}
 */
export function nulByteLine(buffer) {
  const index = buffer.indexOf(0);
  if (index < 0) return null;
  let line = 1;
  for (let i = 0; i < index; i++) if (buffer[i] === 10) line += 1;
  return line;
}

/**
 * Throw when a SQL file holds a raw NUL byte. Readable files with no NUL
 * pass silently.
 * @param {string} path
 * @param {(path: string) => Uint8Array} read
 */
export function guardSqlFile(path, read = readFileSync) {
  const line = nulByteLine(read(path));
  if (line === null) return;
  throw new Error(
    `${path}: raw NUL byte at line ${line}; wrangler d1 execute --remote --file would silently drop ` +
      "every statement after it (relaton-api-js#155)",
  );
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const path of process.argv.slice(2)) {
    try {
      guardSqlFile(path);
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }
  }
}
