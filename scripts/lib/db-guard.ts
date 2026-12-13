/**
 * Penjaga database untuk skrip seed/manual (dipakai seed-knowledge-*.ts). Sama dengan penjaga seed-anggota-demo.ts dan backfill:
 * NODE_ENV bukan production; (bila `localOnly`) host localhost/127.0.0.1/::1 tanpa parameter pengalih; setelah terhubung, nama database,
 * port, dan alamat server harus cocok dengan URL dan alamatnya tidak publik. Batas: tidak ada program yang mendeteksi SEMUA tunnel.
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { PrismaClient } from '@green-community/database';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const REDIRECTING_PARAMS = ['host', 'hostaddr', 'service'];

export function resolveDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  for (const candidate of [join(__dirname, '..', '..', '.env'), join(__dirname, '..', '..', 'packages', 'database', '.env')]) {
    if (!existsSync(candidate)) continue;
    const match = readFileSync(candidate, 'utf8').match(/^DATABASE_URL=(.+)$/m);
    if (match) return match[1].trim().replace(/^["']|["']$/g, '');
  }
  throw new Error('DATABASE_URL tidak ditemukan');
}

function isLoopbackOrPrivate(address: string): boolean {
  const lower = address.toLowerCase();
  if (lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')) return true;
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) return false;
  const [a, b] = parts;
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

export function assertLocalDatabaseUrl(): { raw: string; url: URL } {
  if (process.env.NODE_ENV === 'production') throw new Error('Ditolak: NODE_ENV=production.');
  const raw = resolveDatabaseUrl();
  const url = new URL(raw);
  if (!LOCAL_HOSTS.has(url.hostname)) throw new Error(`Ditolak: host database "${url.hostname}" bukan localhost.`);
  for (const key of REDIRECTING_PARAMS) {
    if (url.searchParams.has(key)) throw new Error(`Ditolak: URL database memuat parameter "${key}" yang bisa mengalihkan koneksi.`);
  }
  return { raw, url };
}

export async function verifyConnectedServer(prisma: PrismaClient, url: URL): Promise<{ summary: string; db: string }> {
  const rows = await prisma.$queryRaw<{ db: string; addr: string | null; port: string }[]>`
    select current_database() as db, host(inet_server_addr()) as addr, current_setting('port') as port
  `;
  const { db, addr, port } = rows[0];
  const expectedDb = decodeURIComponent(url.pathname.replace('/', ''));
  const expectedPort = url.port || '5432';
  if (db !== expectedDb) throw new Error(`Ditolak: server melaporkan database "${db}", URL menyebut "${expectedDb}".`);
  if (port !== expectedPort) throw new Error(`Ditolak: port server (${port}) berbeda dari URL (${expectedPort}); ciri tunnel/port-forward.`);
  if (addr !== null && !isLoopbackOrPrivate(addr)) throw new Error(`Ditolak: server melaporkan alamat publik ${addr}.`);
  return { summary: `${url.hostname}:${expectedPort}/${db} (server ${addr ?? 'socket lokal'}, port ${port})`, db };
}
