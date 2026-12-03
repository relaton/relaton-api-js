import { test } from "node:test";
import assert from "node:assert/strict";
import { rowsOf, toMissRecords, toJsonLines, truncatedCount } from "./grammar_miss_jsonl.mjs";

const row = ({ input = "ISO 9001:2015", ...fields }) => ({
  timestamp: "2026-11-22 12:00:00",
  input,
  reason: "no_grammar",
  flavor: "",
  input_length: input.length,
  sample_interval: 1,
  ...fields,
});

test("a row becomes one pubid-grammar-miss/v1 record", () => {
  assert.deepEqual(toMissRecords([row({})]), [{
    input: "ISO 9001:2015",
    consumer: "relaton-api-js",
    context: "resolve",
    timestamp: "2026-11-22T12:00:00Z",
    reason: "no_grammar",
  }]);
});

test("the AE timestamp becomes ISO8601 in UTC", () => {
  const [record] = toMissRecords([row({ timestamp: "2026-11-22T12:00:00.000Z" })]);
  assert.equal(record.timestamp, "2026-11-22T12:00:00Z");
});

test("the input passes through untouched", () => {
  const input = "  ISO&nbsp;9001 :2015\r\n​";
  const [record] = toMissRecords([row({ input, input_length: input.length })]);
  assert.equal(record.input, input);
});

test("the flavor hint and the sample interval appear only when they carry a value", () => {
  const [record] = toMissRecords([row({ flavor: "iso", sample_interval: 4 })]);
  assert.equal(record.flavor_hint, "iso");
  assert.equal(record.sample_interval, 4);
});

test("an input longer than the stored blob is left out, because the intake needs the input exactly as received", () => {
  const rows = [row({ input: "x".repeat(256), input_length: 400 }), row({ input: "y".repeat(256), input_length: 256 })];
  assert.deepEqual(toMissRecords(rows).map((record) => record.input), ["y".repeat(256)]);
  assert.equal(truncatedCount(rows), 1);
});

test("a datapoint without a stored length is kept", () => {
  const rows = [row({ input_length: 0 })];
  assert.equal(toMissRecords(rows).length, 1);
  assert.equal(truncatedCount(rows), 0);
});

test("the JSON lines carry one parseable record per row", () => {
  const text = toJsonLines(toMissRecords([row({}), row({ input: "IEC 99" })]));
  const lines = text.trimEnd().split("\n");
  assert.equal(lines.length, 2);
  for (const line of lines) {
    const record = JSON.parse(line);
    for (const field of ["input", "consumer", "timestamp"]) assert.equal(typeof record[field], "string");
  }
});

test("no rows give no output", () => {
  assert.equal(toJsonLines(toMissRecords([])), "");
});

test("the rows come from the data array of the AE answer", () => {
  assert.deepEqual(rowsOf({ meta: [], data: [row({})], rows: 1 }), [row({})]);
});

test("an AE answer without a data array is an error", () => {
  assert.throws(() => rowsOf({ errors: [{ message: "bad query" }] }), /no data array/);
});
