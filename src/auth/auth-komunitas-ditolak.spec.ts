/**
 * UX18 (QA kelompok 9): Pengurus komunitas yang pendaftarannya DITOLAK melihat alasan penolakan dari admin saat masuk,
 * bukan hanya pesan statis. Alasan hanya muncul setelah kata sandi benar. Berjalan di rumahpilah_test.
 * Jalankan: pnpm test:buntu
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword } from '@green-community/database';
import type { PrismaService } from '../prisma/prisma.service';
import { cleanupFixtures, createTestPrisma, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { AuthService } from './auth.service';

let prisma: PrismaService;
let auth: AuthService;
const PASSWORD = 'RahasiaUji#2026';

async function pengurusKomunitas(status: 'PENDING' | 'REVIEW' | 'REJECTED', note?: string) {
  const k = await makeKomunitas(prisma);
  await prisma.komunitas.update({
    where: { id: k.id },
    data: { verificationStatus: status, ...(note ? { documents: { note } } : {}) }
  });
  const u = await makeUser(prisma);
  await prisma.user.update({ where: { id: u.id }, data: { passwordHash: hashPassword(PASSWORD) } });
  await makeMembership(prisma, u.id, k.id, 'PENGURUS');
  return Object.assign(u, { komunitasName: k.name });
}

async function loginError(email: string, password: string): Promise<string> {
  try {
    await auth.login(email, password);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error('login seharusnya ditolak');
}

before(async () => {
  prisma = await createTestPrisma();
  auth = new AuthService(prisma, null as never, null as never, null as never, null as never);
});
after(async () => {
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('UX18: pesan masuk Pengurus komunitas yang ditolak memuat alasan admin', () => {
  it('ditolak_dengan_alasan_menampilkan_alasan', async () => {
    const u = await pengurusKomunitas('REJECTED', 'Foto KTP tidak terbaca');
    const message = await loginError(u.email, PASSWORD);
    assert.match(message, /ditolak/);
    assert.match(message, /Foto KTP tidak terbaca/);
  });

  it('ditolak_tanpa_catatan_tetap_pesan_lama', async () => {
    const u = await pengurusKomunitas('REJECTED');
    assert.equal(await loginError(u.email, PASSWORD), 'Pendaftaran komunitas Anda ditolak. Hubungi admin untuk informasi lebih lanjut.');
  });

  it('kata_sandi_salah_tidak_membocorkan_alasan', async () => {
    const u = await pengurusKomunitas('REJECTED', 'Foto KTP tidak terbaca');
    const message = await loginError(u.email, 'salah-total');
    assert.equal(message, 'Email atau kata sandi salah');
  });

  // UX01 (PERBAIKAN-11): yang menunggu verifikasi adalah KOMUNITASNYA, bukan akun; pesan menyebut nama komunitas.
  // RGA01: nama dikutip apa adanya, tidak didahului "Komunitas" (nama hampir selalu sudah diawali kata itu).
  it('menunggu_verifikasi_tidak_menampilkan_catatan_arsip', async () => {
    const u = await pengurusKomunitas('REVIEW', 'Catatan internal admin');
    const message = await loginError(u.email, PASSWORD);
    assert.equal(
      message,
      `Pendaftaran komunitas "${u.komunitasName}" masih menunggu verifikasi admin. Anda bisa masuk setelah komunitas disetujui.`
    );
    assert.doesNotMatch(message, /Komunitas Komunitas/);
  });
});
