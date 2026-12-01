// relaton-api-js#190: two transient failure modes take reads down briefly,
// and consumers (the MCP server, the site islands, contract CI) must be
// able to tell "back off for a minute" apart from "the service is down".
// Both are classified in exactly one place and the error path and
// /v3/status share the classification.
//
// 1. Import windows: while a wave's SQL file executes, the database
//    rejects every query with the long-running-import marker. (With the
//    blue-green lane these land only on the database nobody reads; the
//    classifier remains for single-DB degraded mode and manual lanes.)
// 2. Bursts: D1 rejects queries with the 10-second-window overload error
//    when a cold or busy database exceeds its CPU budget — observed on
//    freshly promoted databases and heavy census queries.
export const IMPORT_PROBLEM_TYPE = "https://api.relaton.org/problems/importing";
export const OVERLOAD_PROBLEM_TYPE = "https://api.relaton.org/problems/overloaded";
export const RETRY_AFTER_SECONDS = 60;

export function isImportError(message: string): boolean {
  return /long-running import|import is in progress/i.test(message ?? "");
}

export function isOverloadError(message: string): boolean {
  return /D1 DB is overloaded|too many resources consumed within a 10 second window/i.test(message ?? "");
}

export function isRetryableReadError(message: string): boolean {
  return isImportError(message) || isOverloadError(message);
}

export function importProblem() {
  return {
    type: IMPORT_PROBLEM_TYPE,
    title: "Dataset import in progress",
    status: 503,
    detail:
      "Reads are briefly unavailable while an ingest import runs into the dataset. Retry shortly.",
  };
}

export function overloadProblem() {
  return {
    type: OVERLOAD_PROBLEM_TYPE,
    title: "Dataset busy",
    status: 503,
    detail:
      "The dataset is briefly over its query budget. The answer is to retry shortly, not that the service is down.",
  };
}

export function retryableReadProblem(message: string) {
  return isImportError(message) ? importProblem() : overloadProblem();
}

// Kept for existing imports; new call sites use the retryable-read pair.
export const IMPORT_RETRY_AFTER_SECONDS = RETRY_AFTER_SECONDS;
