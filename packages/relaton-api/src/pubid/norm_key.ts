const SCOPE_WRAPPER = /^([A-Za-z0-9]{1,8})\((.+)\)$/;

export function normalizeCode(input: string): string {
  return input
    .replace(/[—–]/g, "-")
    .replace(/[\p{Z} ]+/gu, " ")
    .trim()
    .replace(SCOPE_WRAPPER, (_m, _scope: string, inner: string) => inner);
}

export function normKey(input: string): string {
  return normalizeCode(input).toUpperCase().replace(/\s+/g, "");
}
