/**
 * RGD09: akun yang disuspend atau dinonaktifkan admin, saat masuk dengan sandi benar, diberi tahu status akunnya, bukan
 * "Email atau kata sandi salah". Status hanya disebut setelah sandi terverifikasi, jadi tidak membocorkan keberadaan akun.
 * Berjalan di rumahpilah_test.
 * Jalankan: pnpm test:status-akun
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword } from '@green-community/database';
import type { PrismaService } from '../prisma/prisma.service';
import { cleanupFixtures, createTestPrisma, makeUser } from '../savings/test-support';
import { AuthService } from './auth.service';

let prisma: PrismaService;
let auth: AuthService;
const PASSWORD = 'RahasiaUji#2026';

async function userWithStatus(status: 'SUSPENDED' | 'INACTIVE') {
  const u = await makeUser(prisma);
  await prisma.user.update({ where: { id: u.id }, data: { status, passwordHash: hashPassword(PASSWORD) } });
  return u;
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

describe('RGD09: pesan masuk untuk akun yang disuspend atau dinonaktifkan', () => {
  it('disuspend_sandi_benar_menyebut_status', async () => {
    const u = await userWithStatus('SUSPENDED');
    assert.equal(
      await loginError(u.email, PASSWORD),
      'Akun Anda sedang disuspend admin, jadi belum bisa masuk. Hubungi admin untuk informasi lebih lanjut.'
    );
  });

  it('dinonaktifkan_sandi_benar_menyebut_status', async () => {
    const u = await userWithStatus('INACTIVE');
    assert.equal(
      await loginError(u.email, PASSWORD),
      'Akun Anda sudah dinonaktifkan admin, jadi belum bisa masuk. Hubungi admin untuk informasi lebih lanjut.'
    );
  });

  it('sandi_salah_tetap_pesan_umum', async () => {
    const u = await userWithStatus('SUSPENDED');
    assert.equal(await loginError(u.email, 'salah-total'), 'Email atau kata sandi salah');
  });
});
