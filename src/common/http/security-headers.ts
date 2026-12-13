/**
 * A25: header keamanan dasar untuk semua respons API (pengganti ringan `helmet`, tanpa dependensi baru).
 * - `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` selalu.
 * - `Content-Security-Policy` ketat untuk respons `/api` (JSON tidak butuh skrip); dilewati untuk Swagger `/api/docs` (dev) yang memuat skrip.
 * - `Strict-Transport-Security` hanya di produksi (HTTPS); di dev lokal HTTP header ini tidak berarti dan bisa mengganggu localhost.
 * `X-Powered-By` dimatikan di main.ts (`app.disable('x-powered-by')`). Cek ulang saat deploy (reverse proxy bisa menambah/menimpa header).
 */
export interface HeaderTarget {
  setHeader(name: string, value: string): unknown;
}

export function applySecurityHeaders(res: HeaderTarget, path: string, isProduction: boolean): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  // Gambar `/uploads` dibuka langsung di tab peramban; CSP `default-src 'none'` bisa menghalangi tampilannya, jadi hanya untuk `/api`.
  if (path.startsWith('/api') && !path.startsWith('/api/docs')) {
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  }
  if (isProduction) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
}

/** Middleware Express untuk `app.use(...)`. */
export function securityHeadersMiddleware(isProduction: boolean) {
  return (req: { path?: string; url?: string }, res: HeaderTarget, next: () => void) => {
    applySecurityHeaders(res, req.path ?? req.url ?? '', isProduction);
    next();
  };
}
