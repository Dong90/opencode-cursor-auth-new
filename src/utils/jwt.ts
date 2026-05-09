export interface JWTPayload {
  sub?: string;
  email?: string;
  exp?: number;
  iss?: string;
  aud?: string;
  [key: string]: unknown;
}

function base64UrlToBuffer(segment: string): Buffer {
  const b64 = segment.replace(/-/g, "+").replace(/_/g, "/");
  const rem = b64.length % 4;
  const padded = rem === 0 ? b64 : b64 + "=".repeat(4 - rem);
  return Buffer.from(padded, "base64");
}

export function decodeJWT(token: string): JWTPayload | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) {
      return null;
    }
    const payload = parts[1];
    if (typeof payload !== "string") {
      return null;
    }
    const decoded = base64UrlToBuffer(payload).toString("utf-8");
    return JSON.parse(decoded);
  } catch {
    return null;
  }
}
