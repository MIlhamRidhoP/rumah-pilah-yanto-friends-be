/**
 * Dua perbaikan penutup:
 *  1. `/auth/me` `inactiveMemberships` satu entri per komunitas (orang dengan beberapa baris INACTIVE di komunitas yang sama tidak dobel).
 *  2. PATCH /komunitas/:komunitasId/members/by-user/:userId/status: nonaktif/aktifkan SEMUA baris keanggotaan satu orang secara atomik.
 * Berjalan di rumahpilah_test. Jalankan: pnpm test:status-orang (lewat pembungkus uji).
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { toAuthUser, type UserWithRoles } from '../auth/auth-user.mapper';
import type { AuthService } from '../auth/auth.service';
import type { PrismaService } from '../prisma/prisma.service';
import { authUser, cleanupFixtures, createTestPrisma, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { KOMUNITAS_ROLES_KEY } from '../common/decorators/komunitas-role.decorator';
import { UpdateMemberStatusDto } from './dto/update-member-status.dto';
import { KomunitasController } from './komunitas.controller';
import { KomunitasService } from './komunitas.service';

describe('toAuthUser: inactiveMemberships satu entri per komunitas', () => {
  const baris = (
    id: string,
    komunitasId: string,
    role: 'PENGURUS' | 'PETUGAS' | 'ANGGOTA',
    deactivatedAt: string | null,
    status: 'ACTIVE' | 'INACTIVE' = 'INACTIVE'
  ) => ({
    id,
    komunitasId,
    role,
    memberCode: null,
    status,
    deactivatedAt: deactivatedAt ? new Date(deactivatedAt) : null,
    deactivatedReason: 'alasan',
    komunitas: { name: komunitasId, verificationStatus: 'APPROVED' }
  });
  const user = (memberships: ReturnType<typeof baris>[]) =>
    toAuthUser({ id: 'u1', email: 'a@b.test', name: 'A', avatarUrl: null, globalRoles: [], memberships } as unknown as UserWithRoles);

  it('dua_baris_inactive_di_komunitas_sama_hanya_satu_entri_peran_tertinggi', () => {
    const u = user([baris('m1', 'k1', 'ANGGOTA', '2026-12-01T00:00:00Z'), baris('m2', 'k1', 'PETUGAS', '2026-11-01T00:00:00Z')]);
    assert.equal(u.inactiveMemberships!.length, 1);
    assert.equal(u.inactiveMemberships![0].role, 'PETUGAS');
    assert.equal(u.inactiveMemberships![0].membershipId, 'm2');
  });

  it('tiga_peran_memilih_PENGURUS_urutan_masukan_tidak_berpengaruh', () => {
    const rows = [baris('a', 'k1', 'ANGGOTA', null), baris('b', 'k1', 'PENGURUS', null), baris('c', 'k1', 'PETUGAS', null)];
    for (const urut of [rows, [...rows].reverse(), [rows[1], rows[0], rows[2]]]) {
      const u = user(urut);
      assert.equal(u.inactiveMemberships!.length, 1);
      assert.equal(u.inactiveMemberships![0].role, 'PENGURUS');
    }
  });

  it('peran_sama_memilih_deactivatedAt_terbaru', () => {
    const u = user([
      baris('lama', 'k1', 'ANGGOTA', '2026-01-01T00:00:00Z'),
      baris('baru', 'k1', 'ANGGOTA', '2026-06-01T00:00:00Z'),
      baris('nol', 'k1', 'ANGGOTA', null)
    ]);
    assert.equal(u.inactiveMemberships!.length, 1);
    assert.equal(u.inactiveMemberships![0].membershipId, 'baru');
  });

  it('komunitas_berbeda_tetap_terpisah_dan_baris_ACTIVE_di_komunitas_sama_menghapus_entri', () => {
    const u = user([
      baris('m1', 'k1', 'ANGGOTA', null),
      baris('m2', 'k2', 'ANGGOTA', null),
      baris('m3', 'k2', 'PETUGAS', null),
      baris('m4', 'k3', 'ANGGOTA', null),
      baris('m5', 'k3', 'PETUGAS', null, 'ACTIVE')
    ]);
    assert.deepEqual(u.inactiveMemberships!.map((m) => m.komunitasId).sort(), ['k1', 'k2']);
    assert.equal(u.inactiveMemberships!.find((m) => m.komunitasId === 'k2')!.role, 'PETUGAS');
  });
});

describe('PATCH members/by-user/:userId/status', () => {
  let prisma: PrismaService;
  let service: KomunitasService;
  const sent: { userId: string; meta: unknown }[] = [];
  const requestIds: string[] = [];
  const notif = {
    notify: async (userId: string, _t: unknown, _a: unknown, _b: unknown, meta: unknown) => {
      sent.push({ userId, meta });
    }
  };
  const dto = (status: 'ACTIVE' | 'INACTIVE', reason?: string): UpdateMemberStatusDto => ({ status, reason });

  before(async () => {
    prisma = await createTestPrisma();
    const authStub = { assertStillGlobalAdmin: async () => undefined, invalidateSessions: async () => undefined } as unknown as AuthService;
    service = new KomunitasService(prisma, authStub, notif as never, null as never);
  });
  after(async () => {
    await prisma.savingsWithdrawalRequest.deleteMany({ where: { id: { in: requestIds } } });
    await prisma.notification.deleteMany({ where: { user: { email: { startsWith: 'uji-' } } } });
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  /** Komunitas dengan dua Pengurus (kuota bawaan 2), satu orang bertipe Petugas + Anggota. */
  async function setup(extra: Record<string, unknown> = {}) {
    const k0 = await makeKomunitas(prisma, 3);
    const k = await prisma.komunitas.update({ where: { id: k0.id }, data: { verificationStatus: 'APPROVED', ...extra } });
    const pengurus = await makeUser(prisma);
    const pm = await makeMembership(prisma, pengurus.id, k.id, 'PENGURUS');
    const pengurus2 = await makeUser(prisma);
    const pm2 = await makeMembership(prisma, pengurus2.id, k.id, 'PENGURUS');
    const orang = await makeUser(prisma);
    const rolePetugas = await makeMembership(prisma, orang.id, k.id, 'PETUGAS');
    const roleAnggota = await makeMembership(prisma, orang.id, k.id, 'ANGGOTA');
    return {
      k,
      orang,
      rolePetugas,
      roleAnggota,
      pengurus,
      pengurus2,
      pm,
      pm2,
      auth: authUser(pengurus.id, [{ membershipId: pm.id, komunitasId: k.id, role: 'PENGURUS' }]),
      auth2: authUser(pengurus2.id, [{ membershipId: pm2.id, komunitasId: k.id, role: 'PENGURUS' }])
    };
  }
  const statusRows = async (komunitasId: string, userId: string) =>
    (await prisma.komunitasMembership.findMany({ where: { komunitasId, userId } })).map((m) => `${m.role}:${m.status}`).sort();
  const auditCount = (userId: string, komunitasId: string) =>
    prisma.auditLog.count({
      where: { komunitasId, action: 'KOMUNITAS_MEMBER_STATUS_CHANGED', diff: { path: ['userId'], equals: userId } }
    });

  it('nonaktifkan_semua_baris_sekaligus_audit_per_baris_satu_notifikasi_lalu_aktifkan_kembali', async () => {
    const s = await setup();
    sent.length = 0;
    const r = await service.updateMemberStatusByUser(s.k.id, s.orang.id, dto('INACTIVE', '  Pindah kota  '), s.auth);
    assert.equal(r.changedCount, 2);
    assert.equal(r.items.length, 2);
    assert.deepEqual(await statusRows(s.k.id, s.orang.id), ['ANGGOTA:INACTIVE', 'PETUGAS:INACTIVE']);
    const rows = await prisma.komunitasMembership.findMany({ where: { komunitasId: s.k.id, userId: s.orang.id } });
    for (const m of rows) {
      assert.equal(m.deactivatedReason, 'Pindah kota');
      assert.equal(m.deactivatedById, s.pengurus.id);
      assert.ok(m.deactivatedAt);
    }
    assert.equal(await auditCount(s.orang.id, s.k.id), 2);
    assert.equal(sent.filter((n) => n.userId === s.orang.id).length, 1, 'satu notifikasi, bukan satu per baris');

    const lagi = await service.updateMemberStatusByUser(s.k.id, s.orang.id, dto('ACTIVE'), s.auth);
    assert.equal(lagi.changedCount, 2);
    assert.deepEqual(await statusRows(s.k.id, s.orang.id), ['ANGGOTA:ACTIVE', 'PETUGAS:ACTIVE']);
    const aktif = await prisma.komunitasMembership.findMany({ where: { komunitasId: s.k.id, userId: s.orang.id } });
    for (const m of aktif) assert.deepEqual([m.deactivatedReason, m.deactivatedAt, m.deactivatedById], [null, null, null]);
    assert.equal(await auditCount(s.orang.id, s.k.id), 4);
  });

  it('idempoten_baris_yang_sudah_di_status_itu_tidak_diubah_dan_tidak_diaudit_ulang', async () => {
    const s = await setup();
    await service.updateMemberStatusByUser(s.k.id, s.orang.id, dto('INACTIVE', 'Pindah'), s.auth);
    sent.length = 0;
    const ulang = await service.updateMemberStatusByUser(s.k.id, s.orang.id, dto('INACTIVE', 'Alasan lain'), s.auth);
    assert.equal(ulang.changedCount, 0);
    assert.equal(await auditCount(s.orang.id, s.k.id), 2);
    assert.equal(sent.length, 0);
    const m = await prisma.komunitasMembership.findFirstOrThrow({ where: { komunitasId: s.k.id, userId: s.orang.id } });
    assert.equal(m.deactivatedReason, 'Pindah', 'alasan awal tidak tertimpa');
    // Hanya sebagian baris aktif: hanya itu yang berubah.
    await prisma.komunitasMembership.update({ where: { id: s.roleAnggota.id }, data: { status: 'ACTIVE' } });
    const sebagian = await service.updateMemberStatusByUser(s.k.id, s.orang.id, dto('INACTIVE', 'Pindah'), s.auth);
    assert.equal(sebagian.changedCount, 1);
  });

  it('validasi_dto_alasan_wajib_saat_nonaktif_aturan_sama_dengan_jalur_per_baris', async () => {
    const salah = await validate(plainToInstance(UpdateMemberStatusDto, { status: 'INACTIVE' }));
    assert.ok(salah.length > 0);
    assert.equal((await validate(plainToInstance(UpdateMemberStatusDto, { status: 'ACTIVE' }))).length, 0);
    const s = await setup();
    await assert.rejects(
      service.updateMemberStatusByUser(s.k.id, s.orang.id, dto('INACTIVE', ''), s.auth),
      (e: unknown) => e instanceof BadRequestException && /Alasan nonaktif/.test((e as Error).message)
    );
    assert.deepEqual(await statusRows(s.k.id, s.orang.id), ['ANGGOTA:ACTIVE', 'PETUGAS:ACTIVE']);
  });

  it('tidak_untuk_diri_sendiri_dan_orang_tanpa_keanggotaan_404_dan_komunitas_lain_404', async () => {
    const s = await setup();
    await assert.rejects(service.updateMemberStatusByUser(s.k.id, s.pengurus.id, dto('INACTIVE', 'x'), s.auth), BadRequestException);
    assert.deepEqual(await statusRows(s.k.id, s.pengurus.id), ['PENGURUS:ACTIVE']);
    const asing = await makeUser(prisma);
    await assert.rejects(service.updateMemberStatusByUser(s.k.id, asing.id, dto('INACTIVE', 'x'), s.auth), NotFoundException);
    const lain = await setup();
    await assert.rejects(service.updateMemberStatusByUser(s.k.id, lain.orang.id, dto('INACTIVE', 'x'), s.auth), NotFoundException);
  });

  it('pengajuan_pencairan_menunggu_di_satu_baris_menggagalkan_semuanya_tanpa_perubahan_sebagian', async () => {
    const s = await setup();
    const req = await prisma.savingsWithdrawalRequest.create({
      data: { membershipId: s.roleAnggota.id, komunitasId: s.k.id, amount: 10000, requestedById: s.orang.id }
    });
    requestIds.push(req.id);
    await assert.rejects(
      service.updateMemberStatusByUser(s.k.id, s.orang.id, dto('INACTIVE', 'Pindah'), s.auth),
      /pengajuan pencairan yang menunggu/
    );
    assert.deepEqual(await statusRows(s.k.id, s.orang.id), ['ANGGOTA:ACTIVE', 'PETUGAS:ACTIVE']);
    assert.equal(await auditCount(s.orang.id, s.k.id), 0);
  });

  it('pengurus_terakhir_tidak_bisa_dinonaktifkan_dan_baris_anggotanya_ikut_tidak_berubah_atomik', async () => {
    const k0 = await makeKomunitas(prisma, 3);
    const k = await prisma.komunitas.update({ where: { id: k0.id }, data: { verificationStatus: 'APPROVED' } });
    const tunggal = await makeUser(prisma);
    const tm = await makeMembership(prisma, tunggal.id, k.id, 'PENGURUS');
    await makeMembership(prisma, tunggal.id, k.id, 'ANGGOTA');
    const admin = await makeUser(prisma);
    await prisma.globalRoleAssignment.create({ data: { userId: admin.id, role: 'SUPER_ADMIN', regionScope: null } });
    const adminAuth = authUser(admin.id, [], 'SUPER_ADMIN');
    try {
      await assert.rejects(
        service.updateMemberStatusByUser(k.id, tunggal.id, dto('INACTIVE', 'Alasan admin lengkap'), adminAuth),
        (e: unknown) => e instanceof BadRequestException && /Pengurus terakhir/.test((e as Error).message)
      );
      assert.deepEqual(await statusRows(k.id, tunggal.id), ['ANGGOTA:ACTIVE', 'PENGURUS:ACTIVE']);
      assert.ok(tm.id);
    } finally {
      await prisma.globalRoleAssignment.deleteMany({ where: { userId: admin.id } });
    }
  });

  it('petugas_terakhir_boleh_dinonaktifkan_selama_ada_pengurus_aktif_lain', async () => {
    const s = await setup();
    const r = await service.updateMemberStatusByUser(s.k.id, s.orang.id, dto('INACTIVE', 'Pindah'), s.auth);
    assert.equal(r.changedCount, 2);
  });

  it('kuota_staf_penuh_saat_mengaktifkan_kembali_menggagalkan_semua_baris_atomik', async () => {
    const s = await setup({ maxPetugas: 1 });
    await service.updateMemberStatusByUser(s.k.id, s.orang.id, dto('INACTIVE', 'Pindah'), s.auth);
    const pengganti = await makeUser(prisma);
    await makeMembership(prisma, pengganti.id, s.k.id, 'PETUGAS');
    await assert.rejects(service.updateMemberStatusByUser(s.k.id, s.orang.id, dto('ACTIVE'), s.auth), ConflictException);
    assert.deepEqual(await statusRows(s.k.id, s.orang.id), ['ANGGOTA:INACTIVE', 'PETUGAS:INACTIVE'], 'tidak ada yang setengah aktif');
  });

  it('paralel_dua_permintaan_nonaktif_bersamaan_satu_mengubah_yang_lain_idempoten_audit_tidak_dobel', async () => {
    const s = await setup();
    const hasil = await Promise.all([
      service.updateMemberStatusByUser(s.k.id, s.orang.id, dto('INACTIVE', 'Pindah'), s.auth),
      service.updateMemberStatusByUser(s.k.id, s.orang.id, dto('INACTIVE', 'Pindah'), s.auth2),
      service.updateMemberStatusByUser(s.k.id, s.orang.id, dto('INACTIVE', 'Pindah'), s.auth)
    ]);
    assert.deepEqual(hasil.map((h) => h.changedCount).sort(), [0, 0, 2]);
    assert.equal(await auditCount(s.orang.id, s.k.id), 2);
    assert.deepEqual(await statusRows(s.k.id, s.orang.id), ['ANGGOTA:INACTIVE', 'PETUGAS:INACTIVE']);
  });

  it('paralel_dua_pengurus_saling_menonaktifkan_tepat_satu_berhasil_komunitas_tetap_punya_pengurus_aktif', async () => {
    const s = await setup();
    // Admin dipakai sebagai pelaku supaya larangan "diri sendiri" tidak ikut bermain; yang diuji: kunci per komunitas + hitung pengurus lain.
    const admin = await makeUser(prisma);
    await prisma.globalRoleAssignment.create({ data: { userId: admin.id, role: 'SUPER_ADMIN', regionScope: null } });
    const adminAuth = authUser(admin.id, [], 'SUPER_ADMIN');
    try {
      const hasil = await Promise.allSettled([
        service.updateMemberStatusByUser(s.k.id, s.pengurus.id, dto('INACTIVE', 'Alasan admin lengkap'), adminAuth),
        service.updateMemberStatusByUser(s.k.id, s.pengurus2.id, dto('INACTIVE', 'Alasan admin lengkap'), adminAuth)
      ]);
      assert.equal(hasil.filter((h) => h.status === 'fulfilled').length, 1);
      assert.equal(hasil.filter((h) => h.status === 'rejected').length, 1);
      const aktif = await prisma.komunitasMembership.count({ where: { komunitasId: s.k.id, role: 'PENGURUS', status: 'ACTIVE' } });
      assert.equal(aktif, 1);
    } finally {
      await prisma.globalRoleAssignment.deleteMany({ where: { userId: admin.id } });
    }
  });

  it('rute_PATCH_members_by_user_userId_status_hanya_untuk_Pengurus', () => {
    const handler = KomunitasController.prototype.updateMemberStatusByUser;
    assert.equal(Reflect.getMetadata('path', handler), ':komunitasId/members/by-user/:userId/status');
    assert.equal(Reflect.getMetadata('method', handler), 4); // RequestMethod.PATCH
    assert.deepEqual(Reflect.getMetadata(KOMUNITAS_ROLES_KEY, handler), ['PENGURUS']);
    const guards = (Reflect.getMetadata('__guards__', handler) ?? []) as { name: string }[];
    assert.deepEqual(
      guards.map((g) => g.name),
      ['JwtAuthGuard', 'KomunitasRoleGuard']
    );
  });
});
