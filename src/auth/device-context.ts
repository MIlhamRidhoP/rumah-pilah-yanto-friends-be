// Pengurus tahap 4 (keputusan pemilik 11 Des No. 10): label perangkat dan IP kasar untuk daftar "Perangkat yang masuk".

export interface DeviceContext {
  userAgent?: string | null;
  ip?: string | null;
}

type HeaderBag = { headers: Record<string, string | string[] | undefined>; ip?: string };

function firstHeader(v: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(v) ? v[0] : v;
  const t = raw?.trim();
  return t ? t : undefined;
}

/**
 * FE memanggil login/refresh dari server Next, jadi `user-agent`/IP asli perangkat hanya sampai bila FE meneruskannya lewat
 * `x-client-user-agent` dan `x-client-ip`. Tanpa itu: login memakai header langsung; refresh (`explicitOnly`) memakai bawaan sesi lama.
 */
export function deviceContextFromRequest(req: HeaderBag, options?: { explicitOnly?: boolean }): DeviceContext {
  const explicitUa = firstHeader(req.headers['x-client-user-agent']);
  const explicitIp = firstHeader(req.headers['x-client-ip']);
  if (options?.explicitOnly) return { userAgent: explicitUa ?? null, ip: explicitIp ?? null };
  const forwarded = firstHeader(req.headers['x-forwarded-for'])?.split(',')[0]?.trim();
  return {
    userAgent: explicitUa ?? firstHeader(req.headers['user-agent']) ?? null,
    ip: explicitIp ?? forwarded ?? req.ip ?? null
  };
}

/** Menyamarkan IP: IPv4 a.b.*.*, IPv6 dua grup pertama. Hanya bentuk samar yang disimpan. */
export function maskIp(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const clean = ip.trim().replace(/^::ffff:/i, '');
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(clean)) {
    const [a, b] = clean.split('.');
    return `${a}.${b}.*.*`;
  }
  if (clean.includes(':')) {
    const groups = clean.split(':').filter((g) => g.length > 0);
    return groups.length >= 2 ? `${groups[0]}:${groups[1]}::*` : null;
  }
  return null;
}

/** Label singkat dari user-agent, mis. "Android · Chrome". */
export function deviceLabel(userAgent: string | null | undefined): string {
  const ua = userAgent ?? '';
  if (!ua) return 'Perangkat tidak dikenal';
  let os = '';
  if (/android/i.test(ua)) os = 'Android';
  else if (/iphone|ipad|ipod/i.test(ua)) os = 'iOS';
  else if (/windows/i.test(ua)) os = 'Windows';
  else if (/mac os x|macintosh/i.test(ua)) os = 'macOS';
  else if (/cros/i.test(ua)) os = 'ChromeOS';
  else if (/linux/i.test(ua)) os = 'Linux';
  let browser = '';
  if (/edg(e|a|ios)?\//i.test(ua)) browser = 'Edge';
  else if (/opr\/|opera/i.test(ua)) browser = 'Opera';
  else if (/samsungbrowser/i.test(ua)) browser = 'Samsung Internet';
  else if (/firefox|fxios/i.test(ua)) browser = 'Firefox';
  else if (/chrome|crios|chromium/i.test(ua)) browser = 'Chrome';
  else if (/safari/i.test(ua)) browser = 'Safari';
  const parts = [os, browser].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : 'Perangkat tidak dikenal';
}
