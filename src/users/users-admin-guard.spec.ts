/**
 * PERBAIKAN-1 (C01, C02, C17): respons admin pengguna tanpa kolom rahasia, pembatas ubah status (setara deleteUser) beserta AuditLog,
 * dan akun DELETED tidak bisa dimutasi admin. Berjalan di rumahpilah_test. AuthService nyata (hanya prisma yang dipakai metodenya).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { SUPER_ADMIN_EMAIL } from '@green-community/types';
import { AuthService } from '../auth/auth.service';
import { KomunitasService } from '../komunitas/komunitas.service';
import type { PrismaService } from '../prisma/prisma.service';
import { cleanupFixtures, createTestPrisma, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { UsersService } from './users.service';

let prisma: PrismaService;
let users: UsersService;
let komunitas: KomunitasService;

const SECRET_KEYS = ['passwordHash', 'totpSecret', 'tokenVersion', 'mfaFailedAttempts', 'mfaLockedUntil', 'totpEnabledAt'];
const SUMMARY_KEYS = ['createdAt', 'email', 'globalRole', 'id', 'lastActiveAt', 'memberships', 'name', 'phone', 'status'];

// Butir 2: REGIONAL_ADMIN tanpa regionScope ditolak; tes ini memakai Admin Wilayah sungguhan di kecamatan fixture makeKomunitas ('Uji').
async function makeAdmin(role: 'SUPER_ADMIN' | 'REGIONAL_ADMIN') {
  const u = await makeUser(prisma);
  await prisma.globalRoleAssignment.create({ data: { userId: u.id, role, ...(role === 'REGIONAL_ADMIN' ? { regionScope: 'Uji' } : {}) } });
  return u;
}

before(async () => {
  prisma = await createTestPrisma();
  const auth = new AuthService(prisma, null as never, null as never, null as never, null as never);
  users = new UsersService(prisma, auth);
  komunitas = new KomunitasService(prisma, auth, null as never, null as never);
});
after(async () => {
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('C01: respons admin tanpa kolom rahasia', () => {
  it('findByEmail_hanya_mengembalikan_ringkasan', async () => {
    const target = await makeUser(prisma);
    await prisma.user.update({ where: { id: target.id }, data: { totpSecret: 'RAHASIA-UJI' } });
    const result = (await users.findByEmail(target.email)) as unknown as Record<string, unknown>;
    assert.ok(result, 'pengguna ditemukan');
    assert.deepEqual(Object.keys(result).sort(), SUMMARY_KEYS);
    for (const key of SECRET_KEYS) assert.ok(!(key in result), `${key} tidak dikirim`);
    assert.ok(!JSON.stringify(result).includes('RAHASIA-UJI'));
  });

  it('findByEmail_email_tidak_dikenal_null', async () => {
    assert.equal(await users.findByEmail('tidak-ada-sama-sekali@example.test'), null);
  });

  it('updateStatus_hanya_mengembalikan_ringkasan', async () => {
    const actor = await makeAdmin('REGIONAL_ADMIN');
    const target = await makeUser(prisma);
    await makeMembership(prisma, target.id, (await makeKomunitas(prisma)).id, 'ANGGOTA'); // Admin Wilayah hanya melihat pengguna sewilayah
    const result = (await users.updateStatus(target.id, 'SUSPENDED', actor.id)) as unknown as Record<string, unknown>;
    assert.deepEqual(Object.keys(result).sort(), SUMMARY_KEYS);
    assert.equal(result.status, 'SUSPENDED');
  });
});

describe('Terakhir aktif', () => {
  it('diisi dari sesi terbaru; null bila pengguna belum pernah masuk', async () => {
    const pernah = await makeUser(prisma);
    const belum = await makeUser(prisma);
    const terbaru = new Date('2026-12-20T03:00:00.000Z');
    for (const lastUsedAt of [new Date('2026-12-01T03:00:00.000Z'), terbaru]) {
      await prisma.userSession.create({
        data: { userId: pernah.id, familyId: pernah.id, expiresAt: terbaru, revokedAt: terbaru, lastUsedAt }
      });
    }
    assert.equal((await users.getSummary(pernah.id)).lastActiveAt, terbaru.toISOString());
    assert.equal((await users.getSummary(belum.id)).lastActiveAt, null);
    const daftar = await users.list({ search: pernah.email } as never);
    assert.equal(daftar.items.find((u) => u.id === pernah.id)?.lastActiveAt, terbaru.toISOString());
  });
});

describe('C02: pembatas PATCH /users/:id/status', () => {
  // Harus berjalan pertama di berkas ini: tes lain membuat pemegang SUPER_ADMIN aktif yang baru dibersihkan di akhir.
  it('super_admin_terakhir_yang_aktif_tidak_bisa_disuspend', async () => {
    // Pelaku = akun SUPER_ADMIN_EMAIL (Super Admin lewat email, peran REGIONAL_ADMIN), target = satu-satunya pemegang SUPER_ADMIN.
    // Idempoten di DB uji yang sudah berisi akun SUPER_ADMIN_EMAIL dan/atau Super Admin aktif lain (sisa seed/tes lain):
    // akun-akun itu dipinggirkan sementara (email diganti, status SUSPENDED) lalu DIPULIHKAN persis di finally.
    const holder = await prisma.user.findUnique({ where: { email: SUPER_ADMIN_EMAIL }, select: { id: true, email: true, status: true } });
    const actor = await makeAdmin('REGIONAL_ADMIN');
    const lastSuper = await makeAdmin('SUPER_ADMIN');
    const others = await prisma.user.findMany({
      where: { status: 'ACTIVE', id: { notIn: [lastSuper.id, actor.id] }, globalRoles: { some: { role: 'SUPER_ADMIN' } } },
      select: { id: true, status: true }
    });
    try {
      if (holder) await prisma.user.update({ where: { id: holder.id }, data: { email: `parkir-${holder.id}@example.test` } });
      await prisma.user.updateMany({ where: { id: { in: others.map((u) => u.id) } }, data: { status: 'SUSPENDED' } });
      await prisma.user.update({ where: { id: actor.id }, data: { email: SUPER_ADMIN_EMAIL } });
      const othersActive = await prisma.globalRoleAssignment.count({
        where: { role: 'SUPER_ADMIN', userId: { not: lastSuper.id }, user: { status: 'ACTIVE' } }
      });
      assert.equal(othersActive, 0, 'prasyarat: tidak ada Super Admin aktif lain di database uji');
      await assert.rejects(users.updateStatus(lastSuper.id, 'SUSPENDED', actor.id), BadRequestException);
      await assert.rejects(users.updateStatus(lastSuper.id, 'INACTIVE', actor.id), BadRequestException);
      assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: lastSuper.id } })).status, 'ACTIVE');
      // Mengaktifkan tidak pernah dihalangi aturan ini.
      await users.updateStatus(lastSuper.id, 'ACTIVE', actor.id);
    } finally {
      // Bebaskan email khusus untuk tes lain, lalu pulihkan akun yang dipinggirkan.
      await prisma.user.update({ where: { id: actor.id }, data: { email: `bebas-${actor.id}@example.test` } });
      if (holder) await prisma.user.update({ where: { id: holder.id }, data: { email: holder.email, status: holder.status } });
      for (const u of others) await prisma.user.update({ where: { id: u.id }, data: { status: u.status } });
    }
  });

  it('admin_wilayah_tidak_bisa_mengubah_status_akun_admin', async () => {
    const actor = await makeAdmin('REGIONAL_ADMIN');
    const otherAdmin = await makeAdmin('REGIONAL_ADMIN');
    const superAdmin = await makeAdmin('SUPER_ADMIN');
    await assert.rejects(users.updateStatus(otherAdmin.id, 'SUSPENDED', actor.id), ForbiddenException);
    await assert.rejects(users.updateStatus(superAdmin.id, 'SUSPENDED', actor.id), ForbiddenException);
    const fresh = await prisma.user.findUniqueOrThrow({ where: { id: otherAdmin.id } });
    assert.equal(fresh.status, 'ACTIVE');
  });

  it('tidak_bisa_mengubah_status_diri_sendiri', async () => {
    const actor = await makeAdmin('SUPER_ADMIN');
    await assert.rejects(users.updateStatus(actor.id, 'SUSPENDED', actor.id), BadRequestException);
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: actor.id } })).status, 'ACTIVE');
  });

  it('bukan_admin_lagi_ditolak', async () => {
    const actor = await makeUser(prisma);
    const target = await makeUser(prisma);
    await assert.rejects(users.updateStatus(target.id, 'SUSPENDED', actor.id), ForbiddenException);
  });

  it('super_admin_bisa_mensuspend_admin_dan_tercatat_di_audit_log', async () => {
    const actor = await makeAdmin('SUPER_ADMIN');
    const target = await makeAdmin('REGIONAL_ADMIN');
    const before = (await prisma.user.findUniqueOrThrow({ where: { id: target.id } })).tokenVersion;
    await users.updateStatus(target.id, 'SUSPENDED', actor.id);
    const fresh = await prisma.user.findUniqueOrThrow({ where: { id: target.id } });
    assert.equal(fresh.status, 'SUSPENDED');
    assert.ok(fresh.tokenVersion > before, 'sesi target diputus');
    const log = await prisma.auditLog.findFirst({ where: { actorId: actor.id, entityId: target.id, action: 'ADMIN_USER_STATUS_UPDATE' } });
    assert.ok(log, 'AuditLog tertulis');
    assert.deepEqual(log.diff, { status: { from: 'ACTIVE', to: 'SUSPENDED' } });
  });

  it('admin_wilayah_bisa_mensuspend_dan_mengaktifkan_pengguna_biasa', async () => {
    const actor = await makeAdmin('REGIONAL_ADMIN');
    const target = await makeUser(prisma);
    await makeMembership(prisma, target.id, (await makeKomunitas(prisma)).id, 'ANGGOTA'); // Admin Wilayah hanya melihat pengguna sewilayah
    await users.updateStatus(target.id, 'SUSPENDED', actor.id);
    await users.updateStatus(target.id, 'ACTIVE', actor.id);
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: target.id } })).status, 'ACTIVE');
    assert.equal(await prisma.auditLog.count({ where: { actorId: actor.id, entityId: target.id, action: 'ADMIN_USER_STATUS_UPDATE' } }), 2);
  });
});

describe('C17: akun DELETED tidak bisa dimutasi admin', () => {
  async function deletedUser() {
    const u = await makeUser(prisma);
    await prisma.user.update({ where: { id: u.id }, data: { status: 'DELETED', deletedAt: new Date() } });
    return u;
  }

  it('ubah_status_ditolak', async () => {
    const actor = await makeAdmin('SUPER_ADMIN');
    const target = await deletedUser();
    await assert.rejects(users.updateStatus(target.id, 'ACTIVE', actor.id), NotFoundException);
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: target.id } })).status, 'DELETED');
  });

  it('ubah_data_sandi_keanggotaan_dan_peran_ditolak', async () => {
    const actor = await makeAdmin('SUPER_ADMIN');
    const target = await deletedUser();
    const k = await makeKomunitas(prisma);
    await assert.rejects(users.updateUser(target.id, actor.id, { email: `hidup-${target.id}@example.test` }), NotFoundException);
    await assert.rejects(users.resetPassword(target.id, actor.id, 'sandiBaru123'), NotFoundException);
    await assert.rejects(komunitas.setUserMembership(target.id, k.id, 'ANGGOTA', actor.id), NotFoundException);
    await assert.rejects(users.assignGlobalRole(target.id, 'REGIONAL_ADMIN', actor.id), NotFoundException);
    assert.equal(await prisma.globalRoleAssignment.count({ where: { userId: target.id } }), 0);
  });
});
