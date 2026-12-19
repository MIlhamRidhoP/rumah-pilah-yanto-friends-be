import type { NextFunction, Request, Response } from 'express';

/**
 * B-9: semua respons /api membawa `Cache-Control: no-store` (data pribadi dan saldo tidak boleh tersimpan di cache proxy/peramban).
 * Berkas statis /uploads sengaja tidak dilewatkan di sini. Handler tertentu (mis. unduhan berkas) masih boleh menimpa header ini.
 */
export function noStoreApiMiddleware() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const path = (req.originalUrl ?? req.url ?? '').split('?')[0].toLowerCase();
    if (path === '/api' || path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    next();
  };
}
