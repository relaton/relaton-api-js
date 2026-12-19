// Opaque pagination cursor codec shared by the v3 list endpoints: a value
// (a document key, an offset, …) as base64url UTF-8. decodeCursor returns
// null when no cursor was sent and undefined when the token is malformed.
export function decodeCursor(raw: string | undefined): string | null | undefined {
  if (!raw) return null;
  try {
    const binary = atob(raw.replace(/-/g, "+").replace(/_/g, "/"));
    return utf8Of(binary) ?? binary;
  } catch {
    return undefined;
  }
}

function utf8Of(binary: string): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(binary, (ch) => ch.charCodeAt(0)));
  } catch {
    return null;
  }
}

export function encodeCursor(value: string): string {
  const binary = Array.from(new TextEncoder().encode(value), (byte) => String.fromCharCode(byte)).join("");
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
