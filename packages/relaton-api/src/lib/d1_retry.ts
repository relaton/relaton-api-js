// relaton-api-js#387: a burst of reads can trip D1's 10-second-window
// overload ("Dataset busy", or the import-window marker — both classified in
// lib/import_status). The read-only session binding retries a retryable read
// failure a couple of times with a short jittered delay before letting the
// error become the 503 + Retry-After the error path answers.
import { isRetryableReadError } from "./import_status";

/** Retries after the first attempt. */
export const READ_RETRY_ATTEMPTS = 2;
/** Base delay; a jitter of 0..READ_RETRY_JITTER_MS is added, so one retry waits 50-150 ms. */
export const READ_RETRY_BASE_MS = 50;
export const READ_RETRY_JITTER_MS = 100;

const sleepMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function retryingRead<T>(
  work: () => Promise<T>,
  sleep: (ms: number) => Promise<void> = sleepMs,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (attempt >= READ_RETRY_ATTEMPTS || !isRetryableReadError(message)) throw err;
      await sleep(READ_RETRY_BASE_MS + Math.floor(Math.random() * READ_RETRY_JITTER_MS));
    }
  }
}

/**
 * A D1 binding whose read calls retry a retryable read failure. `prepare`,
 * `bind` stay chainable; `all`/`first`/`run`/`raw`/`batch` and `withSession`
 * wrap the binding's own methods, so the SQL and its result shape are the
 * binding's, untouched.
 */
const RAW_STATEMENT = Symbol("relaton.api.rawStatement");

/** The binding's own prepared statement behind a retry wrapper (batch needs the real object). */
function rawStatementOf(statement: D1PreparedStatement): D1PreparedStatement {
  return (statement as unknown as { [RAW_STATEMENT]?: D1PreparedStatement })[RAW_STATEMENT] ?? statement;
}

export function retryingReadDb(db: D1DatabaseSession): D1DatabaseSession {
  const wrapStatement = (stmt: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = {
      bind: (...values: unknown[]) => wrapStatement(stmt.bind(...values)),
      first: <T = unknown>(colName?: string) => retryingRead(() => stmt.first<T>(colName as never)),
      run: <T = unknown>() => retryingRead(() => stmt.run<T>()),
      all: <T = unknown>() => retryingRead(() => stmt.all<T>()),
      raw: <T = unknown>(options?: { columnNames?: boolean }) => retryingRead(() => stmt.raw<T>(options as never)),
      [RAW_STATEMENT]: stmt,
    };
    return wrapped as unknown as D1PreparedStatement;
  };
  return {
    prepare: (query: string) => wrapStatement(db.prepare(query)),
    // The binding's batch takes its own statement objects: unwrap what prepare() wrapped.
    batch: <T = unknown>(statements: D1PreparedStatement[]) =>
      retryingRead(() => db.batch<T>(statements.map(rawStatementOf))),
    getBookmark: () => db.getBookmark(),
  } as unknown as D1DatabaseSession;
}
