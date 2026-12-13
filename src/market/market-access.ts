import { ForbiddenException } from '@nestjs/common';
import type { AuthUser } from '@green-community/types';

/**
 * Akses Pasar berbasis keanggotaan AKTIF pengguna (JwtStrategy memuat hanya keanggotaan ACTIVE per permintaan). Admin global TIDAK
 * diloloskan di sini: Pasar tidak punya akses lintas komunitas (KEPUTUSAN SEMENTARA PR 4).
 */
export function isMemberOf(user: AuthUser, komunitasId: string): boolean {
  return user.memberships.some((m) => m.komunitasId === komunitasId);
}

export function isPengurusOf(user: AuthUser, komunitasId: string): boolean {
  return user.memberships.some((m) => m.komunitasId === komunitasId && m.role === 'PENGURUS');
}

/** Keanggotaan sebagai ANGGOTA di komunitas itu (hanya anggota yang membeli). */
export function buyerMembershipOf(user: AuthUser, komunitasId: string) {
  return user.memberships.find((m) => m.komunitasId === komunitasId && m.role === 'ANGGOTA');
}

export function assertMember(user: AuthUser, komunitasId: string): void {
  if (!isMemberOf(user, komunitasId)) throw new ForbiddenException('Anda bukan anggota komunitas ini');
}

export function assertPengurus(user: AuthUser, komunitasId: string): void {
  if (!isPengurusOf(user, komunitasId)) throw new ForbiddenException('Hanya Pengurus komunitas ini yang dapat mengelola Pasar');
}

export function pageOf(query: { page?: number; pageSize?: number }, max = 50): { page: number; pageSize: number } {
  const page = query.page && query.page > 0 ? Math.floor(query.page) : 1;
  const pageSize = Math.min(query.pageSize && query.pageSize > 0 ? Math.floor(query.pageSize) : 20, max);
  return { page, pageSize };
}
