/**
 * Keputusan pemilik 10 Des: kuota akun staf per komunitas (maxPetugas/maxPengurus), RT/RW permintaan bergabung, dan alasan terkunci
 * pencairan di antrean (withdrawRule). Berjalan di rumahpilah_test.
 * Jalankan: pnpm test:kuota-staf (lewat pembungkus uji)
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ConflictException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AuthService } from '../auth/auth.service';
import type { PrismaService } from '../prisma/prisma.service';
import { authUser, cleanupFixtures, createTestPrisma, makeDeposit, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { SavingsService } from '../savings/savings.service';
import { AntreanService } from './antrean.service';
import { RequestJoinDto } from './dto/request-join.dto';
import { UpdateKomunitasDto } from './dto/update-komunitas.dto';
import { KomunitasService } from './komunitas.service';

let prisma: PrismaService;
let service: KomunitasService;
let admin: { id: string };
const emails: string[] = [];
const withdrawalIds: string[] = [];
const notif = { notify: async () => undefined };

async function approved(data: Record<string, unknown> = {}) {
  const k = await makeKomunitas(prisma, 3, 'BOTH');
  return prisma.komunitas.update({ where: { id: k.id }, data: { verificationStatus: 'APPROVED', verifiedAt: new Date(), ...data } });
}

async function staf(k: { id: string }, role: 'PETUGAS' | 'PENGURUS', n: number) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(await makeMembership(prisma, (await makeUser(prisma)).id, k.id, role));
  return out;
}

const newEmail = () => {
  const e = `kuota-${Math.random().toString(36).slice(2, 10)}@example.test`;
  emails.push(e);
  return e;
};

async function kuotaPenuh(fn: () => Promise<unknown>, pesan: RegExp) {
  await assert.rejects(fn, (e: unknown) => e instanceof ConflictException && pesan.test((e as Error).message));
}

before(async () => {
  prisma = await createTestPrisma();
  const auth = new AuthService(prisma, null as never, null as never, null as never, null as never);
  service = new KomunitasService(prisma, auth, notif as never, null as never);
  admin = await makeUser(prisma);
  await prisma.globalRoleAssignment.create({ data: { userId: admin.id, role: 'REGIONAL_ADMIN', regionScope: 'Uji' } });
});
after(async () => {
  await prisma.savingsWithdrawalRequest.deleteMany({ where: { id: { in: withdrawalIds } } });
  await prisma.user.deleteMany({ where: { email: { in: emails } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('kuota akun staf', () => {
  it('bawaan_petugas_3_pengurus_2_dan_pesan_penuh_sesuai_keputusan', async () => {
    const k = await approved();
    assert.equal(k.maxPetugas, 3);
    assert.equal(k.maxPengurus, 2);
    await staf(k, 'PETUGAS', 3);
    await kuotaPenuh(
      () => service.addMember(k.id, { email: newEmail(), name: 'Baru', role: 'PETUGAS' }, admin.id),
      /^Kuota Petugas komunitas ini penuh \(3 dari 3\)\. Ubah kuota di Pengaturan komunitas\.$/
    );
    await staf(k, 'PENGURUS', 2);
    await kuotaPenuh(
      () => service.addMember(k.id, { email: newEmail(), name: 'Baru', role: 'PENGURUS' }, admin.id),
      /^Kuota Pengurus komunitas ini penuh \(2 dari 2\)/
    );
    // Penolakan terjadi sebelum akun baru dibuat (tanpa akun yatim).
    assert.equal(await prisma.user.count({ where: { email: { in: emails } } }), 0);
    // Anggota biasa tidak terkena kuota.
    const ok = await service.addMember(k.id, { email: newEmail(), name: 'Warga', role: 'ANGGOTA' }, admin.id);
    assert.equal(ok.invited, false);
  });

  it('jalur_undangan_kirim_terima_dan_aktifkan_kembali_ditolak_saat_penuh', async () => {
    const k = await approved({ maxPetugas: 2 });
    const [p1] = await staf(k, 'PETUGAS', 2);
    const adminUser = authUser(admin.id, [], 'REGIONAL_ADMIN');
    // Kirim undangan untuk akun terdaftar: ditolak saat penuh.
    const target = await makeUser(prisma);
    await kuotaPenuh(() => service.addMember(k.id, { email: target.email, name: 'X', role: 'PETUGAS' }, admin.id), /Kuota Petugas/);
    // Terima undangan: undangan dikirim saat kuota longgar, lalu kuota kembali penuh.
    await prisma.komunitas.update({ where: { id: k.id }, data: { maxPetugas: 3 } });
    const sent = await service.addMember(k.id, { email: target.email, name: 'X', role: 'PETUGAS' }, admin.id);
    assert.equal(sent.invited, true);
    await prisma.komunitas.update({ where: { id: k.id }, data: { maxPetugas: 2 } });
    const inv = await prisma.komunitasInvitation.findFirstOrThrow({ where: { komunitasId: k.id, userId: target.id } });
    const terima = () =>
      service.respondInvitation(inv.id, { action: 'ACCEPT' } as never, { ...authUser(target.id, []), email: target.email });
    await kuotaPenuh(terima, /Kuota Petugas/);
    assert.equal(await prisma.komunitasMembership.count({ where: { komunitasId: k.id, userId: target.id, role: 'PETUGAS' } }), 0);
    // Aktifkan kembali keanggotaan staf nonaktif: ditolak saat penuh.
    const idle = await makeMembership(prisma, (await makeUser(prisma)).id, k.id, 'PETUGAS');
    await prisma.komunitasMembership.update({ where: { id: idle.id }, data: { status: 'INACTIVE' } });
    const aktifkan = () =>
      service.updateMemberStatus(k.id, idle.id, { status: 'ACTIVE', reason: 'Uji aktifkan kuota' } as never, adminUser);
    await kuotaPenuh(aktifkan, /Kuota Petugas/);
    // Menonaktifkan tetap boleh; setelah ada slot, mengaktifkan kembali berhasil.
    await service.updateMemberStatus(k.id, p1.id, { status: 'INACTIVE', reason: 'Uji kuota' } as never, adminUser);
    await aktifkan();
    await kuotaPenuh(terima, /Kuota Petugas/);
    // Slot kosong lagi: undangan bisa diterima.
    await service.updateMemberStatus(k.id, idle.id, { status: 'INACTIVE', reason: 'Uji kuota' } as never, adminUser);
    const ok = await terima();
    assert.equal(ok.status, 'ACCEPTED');
  });

  it('jalur_admin_ubah_peran_setUserMembership_ditolak_admin_tidak_dikecualikan', async () => {
    const k = await approved({ maxPengurus: 1 });
    await staf(k, 'PENGURUS', 1);
    const u = await makeUser(prisma);
    await kuotaPenuh(() => service.setUserMembership(u.id, k.id, 'PENGURUS', admin.id), /Kuota Pengurus komunitas ini penuh \(1 dari 1\)/);
    assert.equal(await prisma.komunitasMembership.count({ where: { userId: u.id } }), 0, 'tidak ada keanggotaan setengah jadi');
    // Admin menaikkan kuota dulu, baru boleh.
    await service.update(k.id, { maxPengurus: 2 } as never, admin.id);
    await service.setUserMembership(u.id, k.id, 'PENGURUS', admin.id);
    assert.equal(await prisma.komunitasMembership.count({ where: { userId: u.id, komunitasId: k.id, status: 'ACTIVE' } }), 2);
  });

  it('null_tanpa_batas_dan_data_lama_melebihi_kuota_tidak_dipaksa_turun', async () => {
    const k = await approved({ maxPetugas: null });
    await staf(k, 'PETUGAS', 5);
    const r = await service.addMember(k.id, { email: newEmail(), name: 'Banyak', role: 'PETUGAS' }, admin.id);
    assert.equal(r.invited, false);
    // Pengurus tahap 5 (S6): menurunkan kuota di bawah jumlah aktif lewat update kini DITOLAK 400.
    await assert.rejects(service.update(k.id, { maxPetugas: 2 } as never, admin.id), /Kuota Petugas tidak boleh kurang/);
    // Data lama yang sudah melebihi kuota (diatur langsung di DB): tidak ada keanggotaan yang diubah, hanya penambahan baru ditolak.
    const sebelum = await prisma.komunitasMembership.count({ where: { komunitasId: k.id, role: 'PETUGAS', status: 'ACTIVE' } });
    await prisma.komunitas.update({ where: { id: k.id }, data: { maxPetugas: 2 } });
    assert.equal(await prisma.komunitasMembership.count({ where: { komunitasId: k.id, role: 'PETUGAS', status: 'ACTIVE' } }), sebelum);
    await kuotaPenuh(() => service.addMember(k.id, { email: newEmail(), name: 'Lagi', role: 'PETUGAS' }, admin.id), /\(6 dari 2\)/);
    // Kembali ke tanpa batas lewat null.
    await service.update(k.id, { maxPetugas: null } as never, admin.id);
    assert.equal((await prisma.komunitas.findUniqueOrThrow({ where: { id: k.id } })).maxPetugas, null);
  });

  it('admin_dan_pengurus_mengubah_kuota_dengan_audit_dan_melihat_hitungan_anggota_tidak', async () => {
    const k = await approved();
    const [pm] = await staf(k, 'PENGURUS', 1);
    await staf(k, 'PETUGAS', 2);
    const anggota = await makeUser(prisma);
    const am = await makeMembership(prisma, anggota.id, k.id, 'ANGGOTA');
    const pengurus = authUser(pm.userId, [{ membershipId: pm.id, komunitasId: k.id, role: 'PENGURUS' }]);
    await service.update(k.id, { maxPetugas: 4 } as never, pm.userId); // Pengurus
    await service.update(k.id, { maxPengurus: null } as never, admin.id); // admin
    const logs = await prisma.auditLog.findMany({
      where: { entityId: k.id, action: 'KOMUNITAS_STAFF_LIMITS_CHANGED' },
      orderBy: { createdAt: 'asc' }
    });
    assert.equal(logs.length, 2);
    assert.deepEqual((logs[0].diff as Record<string, unknown>).maxPetugas, { from: 3, to: 4 });
    assert.deepEqual((logs[1].diff as Record<string, unknown>).maxPengurus, { from: 2, to: null });

    const lihatPengurus = (await service.findOneForViewer(k.id, pengurus)) as unknown as Record<string, unknown>;
    assert.equal(lihatPengurus.maxPetugas, 4);
    assert.equal(lihatPengurus.maxPengurus, null);
    assert.equal(lihatPengurus.petugasCount, 2);
    assert.equal(lihatPengurus.pengurusCount, 1);
    const lihatAdmin = (await service.findOneForViewer(k.id, authUser(admin.id, [], 'REGIONAL_ADMIN'))) as unknown as Record<
      string,
      unknown
    >;
    assert.equal(lihatAdmin.petugasCount, 2);
    assert.equal(lihatAdmin.maxPetugas, 4);
    const lihatAnggota = (await service.findOneForViewer(
      k.id,
      authUser(anggota.id, [{ membershipId: am.id, komunitasId: k.id, role: 'ANGGOTA' }])
    )) as unknown as Record<string, unknown>;
    for (const key of ['maxPetugas', 'maxPengurus', 'petugasCount', 'pengurusCount'])
      assert.ok(!(key in lihatAnggota), `${key} tidak bocor ke anggota`);
  });

  it('validasi_dto_kuota_1_sampai_50_atau_null', async () => {
    const ok = async (v: unknown) => (await validate(plainToInstance(UpdateKomunitasDto, v as object))).length === 0;
    assert.equal(await ok({ maxPetugas: 1, maxPengurus: 50 }), true);
    assert.equal(await ok({ maxPetugas: null, maxPengurus: null }), true);
    assert.equal(await ok({ maxPetugas: 0 }), false);
    assert.equal(await ok({ maxPengurus: 51 }), false);
    assert.equal(await ok({ maxPetugas: 2.5 }), false);
  });
});

describe('RT/RW permintaan bergabung', () => {
  it('tersimpan_tersalin_ke_keanggotaan_dan_muncul_di_daftar_dan_antrean', async () => {
    const k = await approved();
    const [pm] = await staf(k, 'PENGURUS', 1);
    const pengurus = authUser(pm.userId, [{ membershipId: pm.id, komunitasId: k.id, role: 'PENGURUS' }]);
    const u = await makeUser(prisma);
    const req = await service.requestJoin(k.id, u.id, ' RT 08/RW 10 ');
    assert.equal(req.rtRw, 'RT 08/RW 10');
    const daftar = await service.listJoinRequests(k.id);
    assert.equal(daftar[0].rtRw, 'RT 08/RW 10');
    const antrean = await new AntreanService(prisma).get(k.id, {}, pengurus);
    const item = antrean.items.find((i) => i.kind === 'BERGABUNG')!;
    assert.equal(item.rtRw, 'RT 08/RW 10');
    await service.resolveJoinRequest(k.id, req.id, { status: 'APPROVED' } as never, pm.userId);
    const m = await prisma.komunitasMembership.findFirstOrThrow({ where: { userId: u.id, komunitasId: k.id, role: 'ANGGOTA' } });
    assert.equal(m.rtRw, 'RT 08/RW 10');
  });

  it('tidak_menimpa_rtrw_keanggotaan_yang_sudah_ada_dan_tanpa_rtrw_tetap_null', async () => {
    const k = await approved();
    const [pm] = await staf(k, 'PENGURUS', 1);
    const u = await makeUser(prisma);
    const am = await makeMembership(prisma, u.id, k.id, 'ANGGOTA');
    await prisma.komunitasMembership.update({ where: { id: am.id }, data: { rtRw: '01/02', status: 'INACTIVE' } });
    const req = await service.requestJoin(k.id, u.id, '08/10');
    await service.resolveJoinRequest(k.id, req.id, { status: 'APPROVED' } as never, pm.userId);
    assert.equal((await prisma.komunitasMembership.findUniqueOrThrow({ where: { id: am.id } })).rtRw, '01/02');
    const u2 = await makeUser(prisma);
    const r2 = await service.requestJoin(k.id, u2.id);
    assert.equal(r2.rtRw, null);
  });

  it('validasi_pola_longgar_maks_20', async () => {
    const ok = async (rtRw?: string) => (await validate(plainToInstance(RequestJoinDto, { rtRw }))).length === 0;
    assert.equal(await ok('RT 08/RW 10'), true);
    assert.equal(await ok('08/10'), true);
    assert.equal(await ok(undefined), true);
    assert.equal(await ok('1'.repeat(21)), false);
    assert.equal(await ok('RT<script>'), false);
  });
});

describe('withdrawRule di antrean PENCAIRAN', () => {
  it('menghitung_anggota_baru_lama_dan_cukup_setoran_tanpa_n_plus_1_dan_sama_dengan_saldo', async () => {
    const k = await approved({ withdrawMinDeposits: 3 });
    const [pm] = await staf(k, 'PENGURUS', 1);
    const pengurus = authUser(pm.userId, [{ membershipId: pm.id, komunitasId: k.id, role: 'PENGURUS' }]);
    const petugas = (await staf(k, 'PETUGAS', 1))[0];
    const baru = await makeMembership(prisma, (await makeUser(prisma)).id, k.id, 'ANGGOTA');
    const lama = await makeMembership(prisma, (await makeUser(prisma)).id, k.id, 'ANGGOTA');
    await prisma.komunitasMembership.update({ where: { id: lama.id }, data: { withdrawExempt: true } });
    const cukup = await makeMembership(prisma, (await makeUser(prisma)).id, k.id, 'ANGGOTA');
    for (let i = 0; i < 3; i++)
      await makeDeposit(prisma, { komunitasId: k.id, petugasMembershipId: petugas.id, anggotaMembershipId: cukup.id });
    await makeDeposit(prisma, { komunitasId: k.id, petugasMembershipId: petugas.id, anggotaMembershipId: baru.id });
    const reqs = new Map<string, string>();
    for (const m of [baru, lama, cukup]) {
      const r = await prisma.savingsWithdrawalRequest.create({
        data: { membershipId: m.id, komunitasId: k.id, amount: 5000, requestedById: m.userId }
      });
      reqs.set(m.id, r.id);
      withdrawalIds.push(r.id);
    }
    const res = await new AntreanService(prisma).get(k.id, { kind: 'PENCAIRAN' }, pengurus);
    const rule = (m: { id: string }) => res.items.find((i) => i.id === reqs.get(m.id))!.withdrawRule!;
    assert.deepEqual(rule(baru), { isNewMember: true, verifiedDeposits: 1, minDeposits: 3, eligible: false });
    assert.equal(rule(lama).eligible, true);
    assert.equal(rule(lama).isNewMember, false);
    assert.deepEqual(rule(cukup), { isNewMember: false, verifiedDeposits: 3, minDeposits: 3, eligible: true });
    // Logika sama dengan GET savings/:id/balance.
    const savings = new SavingsService(prisma, { get: () => undefined } as never);
    for (const m of [baru, lama, cukup]) assert.deepEqual(rule(m), (await savings.getBalance(m.id)).withdrawRule);
  });
});
