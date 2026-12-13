/** Pulls the raw token out of an `Authorization: Bearer <token>` header, or null. */
export function extractBearer(req: { headers: Record<string, string | string[] | undefined> }): string | null {
  const header = req.headers.authorization;
  const value = Array.isArray(header) ? header[0] : header;
  return value?.startsWith('Bearer ') ? value.slice(7) : null;
}
