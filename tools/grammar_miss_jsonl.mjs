#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const CONSUMER = "relaton-api-js";
const CONTEXT = "resolve";

function isoTimestamp(aeTimestamp) {
  const text = String(aeTimestamp).trim();
  const utc = /[zZ]|[+-]\d{2}:?\d{2}$/.test(text) ? text : `${text.replace(" ", "T")}Z`;
  const date = new Date(utc);
  if (Number.isNaN(date.getTime())) throw new Error(`unreadable AE timestamp: ${text}`);
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function isTruncated(row) {
  return Number(row.input_length) > String(row.input).length;
}

export function truncatedCount(rows) {
  return rows.filter(isTruncated).length;
}

export function toMissRecords(rows) {
  return rows.filter((row) => !isTruncated(row)).map((row) => {
    const record = {
      input: String(row.input),
      consumer: CONSUMER,
      context: CONTEXT,
      timestamp: isoTimestamp(row.timestamp),
      reason: row.reason,
    };
    if (row.flavor) record.flavor_hint = row.flavor;
    const sampleInterval = Number(row.sample_interval);
    if (sampleInterval > 1) record.sample_interval = sampleInterval;
    return record;
  });
}

export function rowsOf(answer) {
  if (!Array.isArray(answer?.data)) throw new Error(`the AE SQL answer has no data array: ${JSON.stringify(answer).slice(0, 200)}`);
  return answer.data;
}

export function toJsonLines(records) {
  return records.map((record) => `${JSON.stringify(record)}\n`).join("");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const rows = rowsOf(JSON.parse(readFileSync(0, "utf8")));
  const skipped = truncatedCount(rows);
  if (skipped > 0) console.error(`Left out ${skipped} capped inputs: the intake needs each input exactly as received.`);
  process.stdout.write(toJsonLines(toMissRecords(rows)));
}
