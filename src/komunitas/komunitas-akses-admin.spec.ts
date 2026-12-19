/**
 * PERBAIKAN-5 (B06, C18, C19): allowlist field GET /komunitas/:id untuk non-admin, pembatas admin di PATCH /users/:id/membership,
 * dan komunitas yang tidak APPROVED tidak bisa dioperasikan anggotanya. Berjalan di rumahpilah_test.
 * Jalankan: pnpm exec tsx --test src/komunitas/komunitas-akses-admin.spec.ts
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException, ConflictException, ForbiddenException, UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthService } from '../auth/auth.service';
import { toAuthUser } from '../auth/auth-user.mapper';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { KomunitasRoleGuard } from '../common/guards/komunitas-role.guard';
import type { PrismaService } from '../prisma/prisma.service';
import { authUser, cleanupFixtures, createTestPrisma, fakeConfig, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { KomunitasController } from './komunitas.controller';
import { KomunitasService } from './komunitas.service';

let prisma: PrismaService;
let auth: AuthService;
let service: KomunitasService;
let strategy: JwtStrategy;

// Kolom yang boleh diterima pengguna login biasa (bukan admin global, bukan pengurus komunitas itu).
const PUBLIC_KEYS = [
  'address',
  'backdateLimitDays',
  'contactMember',
  'contactName',
  'contactPhone',
  'correctionLimitDays',
  'createdAt',
  'description',
  'facilities',
  'id',
  'kecamatan',
  'kelurahan',
  'lat',
  'lng',
  'memberCount',
  'name',
  'pengurusCanDeleteDeposits',
  'pengurusCorrectionLimitDays',
  'pengurusCorrectionNeedsApproval',
  'photoUrl',
  'rewardDisplay',
  'selfReportEnabled',
  'slug',
  'suspendedAt',
  'updatedAt',
  'verificationStatus',
  'withdrawMaxAmount',
  'withdrawMinAmount',
  'withdrawMinDeposits'
];
/** B-8: yang bukan anggota komunitas itu (mis. Pengurus komunitas lain) hanya mendapat profil publik, tanpa aturan internal. */
const NON_MEMBER_KEYS = PUBLIC_KEYS.filter(
  (k) =>
    ![
      'backdateLimitDays',
      'correctionLimitDays',
      'pengurusCanDeleteDeposits',
      'pengurusCorrectionLimitDays',
      'pengurusCorrectionNeedsApproval',
      'selfReportEnabled',
      'withdrawMaxAmount',
      'withdrawMinAmount',
      'withdrawMinDeposits'
    ].includes(k)
);
const ADMIN_ONLY_KEYS = [
  'documents',
  'verifiedAt',
  'verifiedById',
  'suspendedById',
  'suspendedByName',
  'suspensionReason',
  'deletedAt',
  'contactMembershipId',
  'contactPhoneOverride',
  'contactNameOverride'
];

// Butir 2: REGIONAL_ADMIN tanpa regionScope ditolak; tes ini memakai Admin Wilayah sungguhan di kecamatan fixture makeKomunitas ('Uji').
async function makeAdmin(role: 'SUPER_ADMIN' | 'REGIONAL_ADMIN') {
  const u = await makeUser(prisma);
  await prisma.globalRoleAssignment.create({ data: { userId: u.id, role, ...(role === 'REGIONAL_ADMIN' ? { regionScope: 'Uji' } : {}) } });
  return u;
}

async function approvedKomunitas() {
  const k = await makeKomunitas(prisma);
  return prisma.komunitas.update({ where: { id: k.id }, data: { verificationStatus: 'APPROVED', verifiedAt: new Date() } });
}

async function tokenVersion(userId: string) {
  return (await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { tokenVersion: true } })).tokenVersion;
}

/** Komunitas APPROVED yang disuspend, dengan dokumen admin, narahubung, override telepon, dan AuditLog suspend berisi alasan. */
async function komunitasDenganDataInternal() {
  const admin = await makeAdmin('REGIONAL_ADMIN');
  const k = await approvedKomunitas();
  const pengurus = await makeUser(prisma);
  const pm = await makeMembership(prisma, pengurus.id, k.id, 'PENGURUS');
  await prisma.komunitas.update({
    where: { id: k.id },
    data: {
      documents: { note: 'CATATAN-ADMIN-RAHASIA' },
      verifiedById: admin.id,
      suspendedAt: new Date(),
      suspendedById: admin.id,
      contactPhone: '081200000001',
      contactMembershipId: pm.id
    }
  });
  await prisma.auditLog.create({
    data: {
      actorId: admin.id,
      action: 'KOMUNITAS_SUSPEND',
      entityType: 'Komunitas',
      entityId: k.id,
      diff: { reason: 'ALASAN-SUSPEND-RAHASIA' }
    }
  });
  return { admin, k, pengurus, pm };
}

before(async () => {
  prisma = await createTestPrisma();
  auth = new AuthService(prisma, null as never, null as never, null as never, null as never);
  service = new KomunitasService(prisma, auth, null as never, null as never);
  strategy = new JwtStrategy(fakeConfig({ JWT_ACCESS_SECRET: 'rahasia-uji' }) as never, prisma);
});
after(async () => {
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('B06: GET /komunitas/:id memakai allowlist untuk non-admin', () => {
  it('anggota_biasa_tidak_menerima_kolom_internal_admin', async () => {
    const { k } = await komunitasDenganDataInternal();
    const anggota = await makeUser(prisma);
    const am = await makeMembership(prisma, anggota.id, k.id, 'ANGGOTA');
    const viewer = authUser(anggota.id, [{ membershipId: am.id, komunitasId: k.id, role: 'ANGGOTA' }]);

    const result = (await service.findOneForViewer(k.id, viewer)) as unknown as Record<string, unknown>;
    assert.deepEqual(Object.keys(result).sort(), PUBLIC_KEYS);
    for (const key of ADMIN_ONLY_KEYS) assert.ok(!(key in result), `${key} tidak dikirim ke anggota`);
    const json = JSON.stringify(result);
    assert.ok(!json.includes('CATATAN-ADMIN-RAHASIA'), 'catatan verifikasi admin tidak bocor');
    assert.ok(!json.includes('ALASAN-SUSPEND-RAHASIA'), 'alasan suspend tidak bocor');
    // Nilai turunan yang dipakai halaman komunitas tetap ada.
    assert.equal(result.contactPhone, '081200000001');
    assert.equal(result.memberCount, 2);
  });

  it('pengguna_tanpa_keanggotaan_hanya_mendapat_profil_publik_tanpa_aturan_internal', async () => {
    const { k } = await komunitasDenganDataInternal();
    const luar = await makeUser(prisma);
    const result = (await service.findOneForViewer(k.id, authUser(luar.id, []))) as unknown as Record<string, unknown>;
    assert.deepEqual(Object.keys(result).sort(), NON_MEMBER_KEYS);
  });

  it('pengurus_komunitas_itu_menerima_kolom_form_profil_tetapi_bukan_kolom_admin', async () => {
    const { k, pengurus, pm } = await komunitasDenganDataInternal();
    const viewer = authUser(pengurus.id, [{ membershipId: pm.id, komunitasId: k.id, role: 'PENGURUS' }]);
    const result = (await service.findOneForViewer(k.id, viewer)) as unknown as Record<string, unknown>;
    assert.equal(result.contactPhoneOverride, '081200000001');
    assert.equal(result.contactMembershipId, pm.id);
    for (const key of ['documents', 'verifiedById', 'suspendedById', 'suspendedByName', 'suspensionReason', 'verifiedAt', 'deletedAt']) {
      assert.ok(!(key in result), `${key} tidak dikirim ke pengurus`);
    }
  });

  it('UY07_pengurus_menerima_nama_narahubung_mentah_untuk_form_override', async () => {
    const { k, pengurus, pm } = await komunitasDenganDataInternal();
    const viewer = authUser(pengurus.id, [{ membershipId: pm.id, komunitasId: k.id, role: 'PENGURUS' }]);
    const tanpaOverride = (await service.findOneForViewer(k.id, viewer)) as unknown as Record<string, unknown>;
    assert.equal(tanpaOverride.contactNameOverride, null, 'tanpa override: kolom mentah kosong');
    assert.equal(tanpaOverride.contactName, pengurus.name, 'nilai turunan tetap nama anggota narahubung');

    await prisma.komunitas.update({ where: { id: k.id }, data: { contactName: 'Sekretariat RW 05' } });
    const denganOverride = (await service.findOneForViewer(k.id, viewer)) as unknown as Record<string, unknown>;
    assert.equal(denganOverride.contactNameOverride, 'Sekretariat RW 05');
    assert.equal(denganOverride.contactName, 'Sekretariat RW 05');
  });

  it('pengurus_komunitas_lain_tidak_mendapat_kolom_form_profil', async () => {
    const { k } = await komunitasDenganDataInternal();
    const other = await approvedKomunitas();
    const u = await makeUser(prisma);
    const m = await makeMembership(prisma, u.id, other.id, 'PENGURUS');
    const result = (await service.findOneForViewer(
      k.id,
      authUser(u.id, [{ membershipId: m.id, komunitasId: other.id, role: 'PENGURUS' }])
    )) as unknown as Record<string, unknown>;
    assert.deepEqual(Object.keys(result).sort(), NON_MEMBER_KEYS);
  });

  it('admin_global_tetap_menerima_kolom_lengkap_untuk_konsol_admin', async () => {
    const { k, admin, pm } = await komunitasDenganDataInternal();
    const result = (await service.findOneForViewer(k.id, authUser(admin.id, [], 'REGIONAL_ADMIN'))) as unknown as Record<string, unknown>;
    assert.equal(result.suspensionReason, 'ALASAN-SUSPEND-RAHASIA');
    assert.equal(result.suspendedByName, admin.name);
    assert.equal(result.suspendedById, admin.id);
    assert.deepEqual(result.documents, { note: 'CATATAN-ADMIN-RAHASIA' });
    assert.equal(result.contactMembershipId, pm.id);
    assert.equal(result.contactPhoneOverride, '081200000001');
  });

  it('narahubung_nonaktif_tidak_ditampilkan_ke_non_pengurus', async () => {
    const { k, pm } = await komunitasDenganDataInternal();
    await prisma.komunitas.update({ where: { id: k.id }, data: { contactPhone: null } });
    await prisma.komunitasMembership.update({ where: { id: pm.id }, data: { status: 'INACTIVE' } });
    const luar = await makeUser(prisma);
    const result = await service.findOneForViewer(k.id, authUser(luar.id, []));
    assert.equal(result.contactMember, null);
  });

  it('controller_meneruskan_pemanggil_ke_allowlist', async () => {
    const { k } = await komunitasDenganDataInternal();
    const luar = await makeUser(prisma);
    const controller = new KomunitasController(service, null as never);
    const result = (await controller.findOne(k.id, authUser(luar.id, []))) as unknown as Record<string, unknown>;
    assert.ok(!('documents' in result) && !('suspensionReason' in result));
  });
});

describe('C18: PATCH /users/:id/membership tidak untuk akun admin kecuali Super Admin, dan tidak untuk diri sendiri', () => {
  it('admin_wilayah_tidak_bisa_memasang_admin_lain_sebagai_pengurus', async () => {
    const actor = await makeAdmin('REGIONAL_ADMIN');
    const target = await makeAdmin('REGIONAL_ADMIN');
    const k = await approvedKomunitas();
    await assert.rejects(service.setUserMembership(target.id, k.id, 'PENGURUS', actor.id), ForbiddenException);
    assert.equal(await prisma.komunitasMembership.count({ where: { userId: target.id } }), 0);
  });

  it('admin_wilayah_tidak_bisa_mengubah_keanggotaan_dirinya_sendiri', async () => {
    const actor = await makeAdmin('REGIONAL_ADMIN');
    const k = await approvedKomunitas();
    await assert.rejects(service.setUserMembership(actor.id, k.id, 'PENGURUS', actor.id), BadRequestException);
    assert.equal(await prisma.komunitasMembership.count({ where: { userId: actor.id } }), 0);
  });

  it('super_admin_pun_tidak_bisa_mengubah_keanggotaan_dirinya_sendiri', async () => {
    const actor = await makeAdmin('SUPER_ADMIN');
    const k = await approvedKomunitas();
    await assert.rejects(service.setUserMembership(actor.id, k.id, 'PENGURUS', actor.id), BadRequestException);
    assert.equal(await prisma.komunitasMembership.count({ where: { userId: actor.id } }), 0);
  });

  it('super_admin_boleh_mengubah_keanggotaan_akun_admin_lain', async () => {
    const actor = await makeAdmin('SUPER_ADMIN');
    const target = await makeAdmin('REGIONAL_ADMIN');
    const k = await approvedKomunitas();
    await service.setUserMembership(target.id, k.id, 'PETUGAS', actor.id);
    assert.equal(await prisma.komunitasMembership.count({ where: { userId: target.id, komunitasId: k.id, status: 'ACTIVE' } }), 2);
  });

  it('admin_wilayah_tetap_boleh_mengubah_keanggotaan_pengguna_biasa', async () => {
    const actor = await makeAdmin('REGIONAL_ADMIN');
    const target = await makeUser(prisma);
    const k = await approvedKomunitas();
    await service.setUserMembership(target.id, k.id, 'ANGGOTA', actor.id);
    assert.equal(await prisma.komunitasMembership.count({ where: { userId: target.id, komunitasId: k.id, role: 'ANGGOTA' } }), 1);
  });

  it('pelaku_yang_peran_adminnya_sudah_dicabut_ditolak', async () => {
    const actor = await makeUser(prisma);
    const target = await makeUser(prisma);
    const k = await approvedKomunitas();
    await assert.rejects(service.setUserMembership(target.id, k.id, 'ANGGOTA', actor.id), ForbiddenException);
    assert.equal(await prisma.komunitasMembership.count({ where: { userId: target.id } }), 0);
  });
});

function guardContext(user: unknown, komunitasId: string): ExecutionContext {
  const handler = () => undefined;
  Reflect.defineMetadata('komunitasRoles', ['PENGURUS', 'PETUGAS', 'ANGGOTA'], handler);
  return {
    getHandler: () => handler,
    getClass: () => Object,
    switchToHttp: () => ({ getRequest: () => ({ user, params: { komunitasId }, body: {} }) })
  } as unknown as ExecutionContext;
}

describe('C19: komunitas yang tidak APPROVED tidak bisa dioperasikan anggotanya', () => {
  for (const status of ['PENDING', 'REVIEW', 'REJECTED'] as const) {
    it(`jwt_strategy_tidak_memuat_keanggotaan_komunitas_${status}`, async () => {
      const k = await makeKomunitas(prisma);
      await prisma.komunitas.update({ where: { id: k.id }, data: { verificationStatus: status } });
      const ok = await approvedKomunitas();
      const u = await makeUser(prisma);
      await makeMembership(prisma, u.id, k.id, 'PETUGAS');
      await makeMembership(prisma, u.id, ok.id, 'ANGGOTA');

      const user = await strategy.validate({ sub: u.id, tokenVersion: await tokenVersion(u.id), user: null as never });
      assert.deepEqual(
        user.memberships.map((m) => m.komunitasId),
        [ok.id],
        'hanya keanggotaan komunitas APPROVED'
      );
      const guard = new KomunitasRoleGuard(new Reflector(), null as never);
      assert.throws(() => guard.canActivate(guardContext(user, k.id)), ForbiddenException);
      assert.equal(guard.canActivate(guardContext(user, ok.id)), true);
    });
  }

  it('komunitas_disuspend_tetap_beroperasi_keputusan_D14_tidak_diubah', async () => {
    const k = await approvedKomunitas();
    await prisma.komunitas.update({ where: { id: k.id }, data: { suspendedAt: new Date() } });
    const u = await makeUser(prisma);
    await makeMembership(prisma, u.id, k.id, 'PETUGAS');
    const user = await strategy.validate({ sub: u.id, tokenVersion: await tokenVersion(u.id), user: null as never });
    assert.deepEqual(
      user.memberships.map((m) => m.komunitasId),
      [k.id]
    );
  });

  it('toAuthUser_untuk_respons_login_juga_menyaring_komunitas_tidak_APPROVED', () => {
    const base = { id: 'u', email: 'u@example.test', name: 'U', avatarUrl: null, globalRoles: [] };
    const user = toAuthUser({
      ...base,
      memberships: [
        { id: 'm1', komunitasId: 'k1', role: 'PETUGAS', memberCode: null, komunitas: { name: 'A', verificationStatus: 'REJECTED' } },
        { id: 'm2', komunitasId: 'k2', role: 'ANGGOTA', memberCode: null, komunitas: { name: 'B', verificationStatus: 'APPROVED' } }
      ]
    } as never);
    assert.deepEqual(
      user.memberships.map((m) => m.komunitasId),
      ['k2']
    );
  });

  it('ditolak_mencabut_sesi_semua_anggota_aktif_komunitas_itu', async () => {
    const admin = await makeAdmin('REGIONAL_ADMIN');
    // Keputusan tim No. 77: komunitas yang sudah APPROVED tidak boleh dikembalikan ke REJECTED; uji pencabutan sesi saat REVIEW -> REJECTED.
    const k = await makeKomunitas(prisma);
    await prisma.komunitas.update({ where: { id: k.id }, data: { verificationStatus: 'REVIEW' } });
    const other = await approvedKomunitas();
    const roles = ['PENGURUS', 'PETUGAS', 'ANGGOTA'] as const;
    const members = [];
    for (const role of roles) {
      const u = await makeUser(prisma);
      await makeMembership(prisma, u.id, k.id, role);
      members.push(u);
    }
    const inactive = await makeUser(prisma);
    const im = await makeMembership(prisma, inactive.id, k.id, 'ANGGOTA');
    await prisma.komunitasMembership.update({ where: { id: im.id }, data: { status: 'INACTIVE' } });
    // Admin global yang juga anggota komunitas itu tidak dikeluarkan.
    await makeMembership(prisma, admin.id, k.id, 'ANGGOTA');
    const outsider = await makeUser(prisma);
    await makeMembership(prisma, outsider.id, other.id, 'PENGURUS');
    const before = new Map<string, number>();
    for (const u of [...members, inactive, outsider, admin]) before.set(u.id, await tokenVersion(u.id));

    await service.verify(k.id, { status: 'REJECTED', note: 'Dokumen tidak lengkap' }, authUser(admin.id, [], 'REGIONAL_ADMIN'));

    for (const u of members) assert.equal(await tokenVersion(u.id), before.get(u.id)! + 1, 'sesi anggota aktif dicabut');
    assert.equal(await tokenVersion(outsider.id), before.get(outsider.id), 'komunitas lain tidak terdampak');
    assert.equal(await tokenVersion(admin.id), before.get(admin.id), 'admin global (juga anggota) tidak terdampak');
    assert.equal(await tokenVersion(inactive.id), before.get(inactive.id), 'keanggotaan nonaktif tidak terdampak');
    await assert.rejects(
      strategy.validate({ sub: members[0].id, tokenVersion: before.get(members[0].id), user: null as never }),
      UnauthorizedException,
      'token lama Pengurus ditolak'
    );
  });

  it('dikembalikan_ke_PENDING_dari_REVIEW_juga_mencabut_sesi', async () => {
    const admin = await makeAdmin('REGIONAL_ADMIN');
    const k = await makeKomunitas(prisma);
    await prisma.komunitas.update({ where: { id: k.id }, data: { verificationStatus: 'REVIEW' } });
    const u = await makeUser(prisma);
    await makeMembership(prisma, u.id, k.id, 'PETUGAS');
    const v = await tokenVersion(u.id);
    await service.verify(k.id, { status: 'PENDING' }, authUser(admin.id, [], 'REGIONAL_ADMIN'));
    assert.equal(await tokenVersion(u.id), v + 1);
  });

  it('disetujui_atau_status_sama_tidak_mencabut_sesi', async () => {
    const admin = await makeAdmin('REGIONAL_ADMIN');
    const k = await makeKomunitas(prisma);
    const u = await makeUser(prisma);
    await makeMembership(prisma, u.id, k.id, 'ANGGOTA');
    const v = await tokenVersion(u.id);
    await service.verify(k.id, { status: 'APPROVED' }, authUser(admin.id, [], 'REGIONAL_ADMIN'));
    await service.verify(k.id, { status: 'APPROVED' }, authUser(admin.id, [], 'REGIONAL_ADMIN'));
    assert.equal(await tokenVersion(u.id), v);
    // Status PENDING disimpan ulang (mis. hanya menambah catatan): tidak mencabut sesi lagi.
    await prisma.komunitas.update({ where: { id: k.id }, data: { verificationStatus: 'PENDING' } });
    await service.verify(k.id, { status: 'PENDING', note: 'catatan' }, authUser(admin.id, [], 'REGIONAL_ADMIN'));
    assert.equal(await tokenVersion(u.id), v);
  });
});

describe('RGD02: perubahan keanggotaan bersamaan membalas 409, bukan 500', () => {
  it('dua_ubah_peran_bersamaan_satu_berhasil_satu_409', async () => {
    const admin = await makeAdmin('REGIONAL_ADMIN');
    const k = await approvedKomunitas();
    const u = await makeUser(prisma);
    await makeMembership(prisma, u.id, k.id, 'ANGGOTA');

    const results = await Promise.allSettled([
      service.setUserMembership(u.id, k.id, 'PETUGAS', admin.id),
      service.setUserMembership(u.id, k.id, 'PETUGAS', admin.id)
    ]);

    const ok = results.filter((r) => r.status === 'fulfilled');
    const fail = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    // Akar flaky: bila permintaan kedua mulai membaca setelah yang pertama commit, ia melihat peran sudah PETUGAS dan selesai
    // idempoten (tanpa kerja, tanpa 409); bila membaca sebelum commit, ia kalah di kunci baris dan dibalas 409. Keduanya sah;
    // yang dilarang: galat selain 409 dan hasil akhir yang berbeda.
    assert.ok(ok.length >= 1, 'sedikitnya satu permintaan berhasil');
    for (const f of fail) {
      assert.ok(f.reason instanceof ConflictException, `harus ConflictException (409), bukan ${f.reason}`);
      assert.match((f.reason as ConflictException).message, /diubah/i);
    }

    const activeRoles = (
      await prisma.komunitasMembership.findMany({ where: { userId: u.id, komunitasId: k.id, status: 'ACTIVE' }, select: { role: true } })
    )
      .map((m) => m.role)
      .sort();
    assert.deepEqual(activeRoles, ['ANGGOTA', 'PETUGAS']);
  });

  it('dua_pindah_komunitas_bersamaan_tidak_500_melainkan_409', async () => {
    const admin = await makeAdmin('REGIONAL_ADMIN');
    const k1 = await approvedKomunitas();
    const k2 = await approvedKomunitas();
    const u = await makeUser(prisma);
    await makeMembership(prisma, u.id, k1.id, 'ANGGOTA');

    const results = await Promise.allSettled([
      service.setUserMembership(u.id, k2.id, 'ANGGOTA', admin.id),
      service.setUserMembership(u.id, k2.id, 'ANGGOTA', admin.id)
    ]);

    const ok = results.filter((r) => r.status === 'fulfilled');
    const fail = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    assert.equal(ok.length, 1, 'tepat satu pemindahan berhasil');
    assert.equal(fail.length, 1, 'pemindahan kedua harus ditolak 409');
    assert.ok(fail[0].reason instanceof ConflictException, `harus ConflictException (409), bukan ${fail[0].reason}`);
  });
});
