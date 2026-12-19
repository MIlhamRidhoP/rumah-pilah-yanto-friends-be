import { Transform } from 'class-transformer';
import type { PrismaService } from '../prisma/prisma.service';
import { ilikeEquals } from './teks-like';

/**
 * A06: email diperlakukan tidak peka huruf besar-kecil. Semua email yang masuk dipangkas dan dikecilkan sebelum disimpan atau dicari.
 * Akun lama yang tersimpan berhuruf besar (sebelum normalisasi ini) tetap ditemukan lewat pencarian case-insensitive.
 * Indeks unik case-insensitive di DB belum ada (butuh migrasi dan pengecekan duplikat di produksi; keputusan pemilik).
 */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Filter Prisma `email` yang tidak peka huruf besar-kecil. */
export function emailInsensitive(email: string) {
  return ilikeEquals(normalizeEmail(email));
}

/** Dekorator DTO: pangkas dan kecilkan email SEBELUM divalidasi (ValidationPipe memakai `transform: true`). */
export function NormalizeEmail(): PropertyDecorator {
  return Transform(({ value }) => (typeof value === 'string' ? normalizeEmail(value) : value));
}

/**
 * Id pengguna untuk sebuah email, tanpa peduli huruf besar-kecil. Kecocokan persis (huruf kecil, lewat indeks unik) didahulukan; bila
 * tidak ada, dicari case-insensitive (akun lama berhuruf besar). Bila ada duplikat beda huruf (data lama), yang tertua dipakai.
 */
export async function findUserIdByEmail(prisma: PrismaService, email: string): Promise<string | null> {
  const normalized = normalizeEmail(email);
  if (!normalized) return null;
  const exact = await prisma.user.findUnique({ where: { email: normalized }, select: { id: true } });
  if (exact) return exact.id;
  const legacy = await prisma.user.findFirst({
    where: { email: emailInsensitive(normalized) },
    orderBy: { createdAt: 'asc' },
    select: { id: true }
  });
  return legacy?.id ?? null;
}
