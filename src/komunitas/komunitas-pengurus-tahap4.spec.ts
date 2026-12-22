/**
 * Pengurus tahap 4 (keputusan pemilik 11 Des): Pengurus dihitung pencatat, "Dihitung oleh" sesi timbang, angka utama hanya
 * VERIFIED (+ pending), ambang berat tidak lazim per komunitas, dan pagar GET monthly-summary.
 * Berjalan di rumahpilah_test; butuh migrasi 20261211110000_pengurus_tahap4. Jalankan lewat pembungkus uji: pnpm run test:pengurus-tahap4
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { KomunitasRoleGuard } from '../common/guards/komunitas-role.guard';
import type { PrismaService } from '../prisma/prisma.service';
import {
  authUser,
  buildWasteService,
  cleanupFixtures,
  createTestPrisma,
  makeCatalogItem,
  makeDepositWithLines,
  makeKomunitas,
  makeMembership,
  makeUser,
  trackDeposit
} from '../savings/test-support';
import { KomunitasController } from './komunitas.controller';
import { SetCountedByDto } from './dto/set-counted-by.dto';
import { UpdateKomunitasDto } from './dto/update-komunitas.dto';
import { KomunitasService } from './komunitas.service';
import { WeighSessionsService } from './weigh-sessions.service';

type Role = 'ANGGOTA' | 'PETUGAS' | 'PENGURUS';
let prisma: PrismaService;
let waste: ReturnType<typeof buildWasteService>;
let service: KomunitasService;
let sessions: WeighSessionsService;
const auth = { invalidateSessions: async () => undefined };
const notifications = { notify: async () => undefined };

async function member(komunitasId: string, role: Role) {
  const user = await makeUser(prisma);
  const m = await makeMembership(prisma, user.id, komunitasId, role);
  return { user, m, auth: authUser(user.id, [{ membershipId: m.id, komunitasId, role }]) };
}

const todayWib = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
const line = (catalogItemId: string, qty: number, unitPrice: number) => ({
  catalogItemId,
  material: 'Bahan uji',
  wasteType: 'PLASTIK' as const,
  qty,
  uom: 'KG' as const,
  unitPrice
});
async function errors<T extends object>(cls: new () => T, plain: Record<string, unknown>) {
  const errs = await validate(plainToInstance(cls, plain));
  return errs.flatMap((e) => Object.values(e.constraints ?? {}));
}

describe('Pengurus tahap 4', () => {
  before(async () => {
    prisma = await createTestPrisma();
    waste = buildWasteService(prisma);
    service = new KomunitasService(prisma, auth as never, notifications as never, null as never);
    sessions = new WeighSessionsService(prisma);
  });
  after(async () => {
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  describe('6. Pengurus dihitung pencatat', () => {
    it('Pengurus bisa mencatat setoran walau tidak ada Petugas sama sekali; pencatat = keanggotaan Pengurus', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const anggota = await member(k.id, 'ANGGOTA');
      const item = await makeCatalogItem(prisma, {
        komunitasId: k.id,
        currentPrice: 3000,
        createdAt: new Date(Date.now() - 40 * 86_400_000)
      });
      const res = await waste.service.create(
        { komunitasId: k.id, anggotaMembershipId: anggota.m.id, totalWeightKg: 2, lines: [line(item.id, 2, 3000)] } as never,
        pengurus.auth
      );
      trackDeposit(res.id);
      const row = await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: res.id } });
      assert.equal(row.petugasMembershipId, pengurus.m.id);
      assert.equal(row.recordedByMembershipId, pengurus.m.id);
    });

    it('perilaku lama tetap: bila ada Petugas aktif dan Pengurus mencatat, kolom petugas memakai Petugas itu', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const petugas = await member(k.id, 'PETUGAS');
      const anggota = await member(k.id, 'ANGGOTA');
      const item = await makeCatalogItem(prisma, {
        komunitasId: k.id,
        currentPrice: 3000,
        createdAt: new Date(Date.now() - 40 * 86_400_000)
      });
      const res = await waste.service.create(
        { komunitasId: k.id, anggotaMembershipId: anggota.m.id, totalWeightKg: 1, lines: [line(item.id, 1, 3000)] } as never,
        pengurus.auth
      );
      trackDeposit(res.id);
      const row = await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: res.id } });
      assert.equal(row.petugasMembershipId, petugas.m.id);
      assert.equal(row.recordedByMembershipId, pengurus.m.id);
    });

    it('Petugas terakhir boleh dinonaktifkan bila masih ada Pengurus aktif', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const petugas = await member(k.id, 'PETUGAS');
      await service.updateMemberStatus(k.id, petugas.m.id, { status: 'INACTIVE', reason: 'Pindah tugas' } as never, pengurus.auth);
      const row = await prisma.komunitasMembership.findUniqueOrThrow({ where: { id: petugas.m.id } });
      assert.equal(row.status, 'INACTIVE');
    });

    it('Petugas terakhir tidak boleh dinonaktifkan bila tidak ada Pengurus aktif', async () => {
      const k = await makeKomunitas(prisma);
      const petugas = await member(k.id, 'PETUGAS');
      await assert.rejects(
        service.updateMemberStatus(k.id, petugas.m.id, { status: 'INACTIVE', reason: 'Uji' } as never),
        (e: Error) => e instanceof BadRequestException && /terakhir/.test(e.message)
      );
    });

    it('Petugas terakhir boleh dikeluarkan bila masih ada Pengurus aktif', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const petugas = await member(k.id, 'PETUGAS');
      await service.removeMember(k.id, petugas.m.id, pengurus.auth, 'Tidak aktif lagi');
      assert.equal(await prisma.komunitasMembership.count({ where: { id: petugas.m.id } }), 0);
    });

    it('mengeluarkan orang berperan ganda menghapus semua perannya di komunitas ini saja', async () => {
      const k = await makeKomunitas(prisma);
      const lain = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const petugas = await member(k.id, 'PETUGAS');
      await makeMembership(prisma, petugas.user.id, k.id, 'ANGGOTA');
      await makeMembership(prisma, petugas.user.id, lain.id, 'ANGGOTA');
      await service.removeMember(k.id, petugas.m.id, pengurus.auth, 'Uji peran ganda');
      assert.equal(await prisma.komunitasMembership.count({ where: { userId: petugas.user.id, komunitasId: k.id } }), 0);
      assert.equal(await prisma.komunitasMembership.count({ where: { userId: petugas.user.id, komunitasId: lain.id } }), 1);
      const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'KOMUNITAS_MEMBER_REMOVED', entityId: petugas.m.id } });
      assert.deepEqual((audit.diff as { roles?: string[] }).roles?.slice().sort(), ['ANGGOTA', 'PETUGAS']);
    });

    it('riwayat setoran di peran Anggota menahan pengeluaran lewat baris Petugas; tidak ada yang terhapus', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const petugas = await member(k.id, 'PETUGAS');
      const anggota = await makeMembership(prisma, petugas.user.id, k.id, 'ANGGOTA');
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 3000 });
      const d = await makeDepositWithLines(prisma, {
        komunitasId: k.id,
        petugasMembershipId: pengurus.m.id,
        anggotaMembershipId: anggota.id,
        lines: [{ catalogItemId: item.id, qty: 2, unitPrice: 3000 }]
      });
      trackDeposit(d.id);
      await assert.rejects(service.removeMember(k.id, petugas.m.id, pengurus.auth, 'Uji'), /riwayat setoran/);
      assert.equal(await prisma.komunitasMembership.count({ where: { userId: petugas.user.id, komunitasId: k.id } }), 2);
    });

    it('Pengurus tidak bisa mengeluarkan dirinya lewat baris Anggota miliknya', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      await member(k.id, 'PENGURUS');
      const anggota = await makeMembership(prisma, pengurus.user.id, k.id, 'ANGGOTA');
      await assert.rejects(service.removeMember(k.id, anggota.id, pengurus.auth, 'Uji'), BadRequestException);
      assert.equal(await prisma.komunitasMembership.count({ where: { userId: pengurus.user.id, komunitasId: k.id } }), 2);
    });

    it('Petugas terakhir boleh diturunkan menjadi Anggota bila masih ada Pengurus aktif', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const petugas = await member(k.id, 'PETUGAS');
      const res = await service.changeMemberRole(k.id, petugas.m.id, { role: 'ANGGOTA' } as never, pengurus.auth);
      assert.ok(res);
    });

    it('Pengurus terakhir tetap tidak boleh dinonaktifkan', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const admin = await makeUser(prisma);
      await assert.rejects(
        service.updateMemberStatus(
          k.id,
          pengurus.m.id,
          { status: 'INACTIVE', reason: 'Uji' } as never,
          authUser(admin.id, [], 'SUPER_ADMIN')
        ),
        BadRequestException
      );
    });
  });

  describe('7. Dihitung oleh', () => {
    async function sesi() {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const petugasA = await member(k.id, 'PETUGAS');
      const petugasB = await member(k.id, 'PETUGAS');
      const anggota = await member(k.id, 'ANGGOTA');
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 3000 });
      const base = { komunitasId: k.id, anggotaMembershipId: anggota.m.id, weighedAt: new Date(), status: 'VERIFIED' as const };
      // A mencatat 2 setoran, B satu: bawaan = A (terbanyak).
      for (const p of [petugasA, petugasA, petugasB]) {
        await makeDepositWithLines(prisma, {
          ...base,
          petugasMembershipId: p.m.id,
          lines: [{ catalogItemId: item.id, qty: 1, unitPrice: 3000 }]
        });
      }
      return { k, pengurus, petugasA, petugasB, anggota };
    }

    it('bawaan = pencatat terbanyak; detail dan daftar mengembalikan countedBy + countedByIsDefault', async () => {
      const s = await sesi();
      const detail = await sessions.getSessionDetail(s.k.id, todayWib(), s.pengurus.auth);
      assert.deepEqual(detail.countedBy, { membershipId: s.petugasA.m.id, name: s.petugasA.user.name, role: 'PETUGAS' });
      assert.equal(detail.countedByIsDefault, true);
      const list = await sessions.listSessions(s.k.id, {}, s.pengurus.auth);
      assert.equal(list.items[0].countedBy?.membershipId, s.petugasA.m.id);
      assert.equal(list.items[0].countedByIsDefault, true);
    });

    it('Pengurus memilih orang lain; tersimpan, tampil sebagai bukan bawaan, dan tercatat di audit', async () => {
      const s = await sesi();
      const res = await sessions.setCountedBy(s.k.id, todayWib(), s.petugasB.m.id, s.pengurus.auth);
      assert.equal(res.countedBy?.membershipId, s.petugasB.m.id);
      assert.equal(res.countedByIsDefault, false);
      const list = await sessions.listSessions(s.k.id, {}, s.pengurus.auth);
      assert.equal(list.items[0].countedBy?.membershipId, s.petugasB.m.id);
      assert.equal(list.items[0].countedByIsDefault, false);
      assert.equal(
        await prisma.auditLog.count({
          where: { komunitasId: s.k.id, action: 'WEIGH_SESSION_COUNTED_BY_SET', actorId: s.pengurus.user.id }
        }),
        1
      );
    });

    it('Pengurus boleh memilih dirinya sendiri; null mengembalikan ke bawaan dan tercatat', async () => {
      const s = await sesi();
      await sessions.setCountedBy(s.k.id, todayWib(), s.pengurus.m.id, s.pengurus.auth);
      const back = await sessions.setCountedBy(s.k.id, todayWib(), null, s.pengurus.auth);
      assert.equal(back.countedByIsDefault, true);
      assert.equal(back.countedBy?.membershipId, s.petugasA.m.id);
      assert.equal(await prisma.auditLog.count({ where: { komunitasId: s.k.id, action: 'WEIGH_SESSION_COUNTED_BY_CLEARED' } }), 1);
    });

    it('Petugas tidak boleh menetapkan (403)', async () => {
      const s = await sesi();
      await assert.rejects(sessions.setCountedBy(s.k.id, todayWib(), s.petugasA.m.id, s.petugasA.auth), ForbiddenException);
    });

    it('menolak Anggota, peran nonaktif, dan keanggotaan komunitas lain', async () => {
      const s = await sesi();
      await assert.rejects(sessions.setCountedBy(s.k.id, todayWib(), s.anggota.m.id, s.pengurus.auth), BadRequestException);
      await prisma.komunitasMembership.update({ where: { id: s.petugasB.m.id }, data: { status: 'INACTIVE' } });
      await assert.rejects(sessions.setCountedBy(s.k.id, todayWib(), s.petugasB.m.id, s.pengurus.auth), BadRequestException);
      const lain = await makeKomunitas(prisma);
      const luar = await member(lain.id, 'PETUGAS');
      await assert.rejects(sessions.setCountedBy(s.k.id, todayWib(), luar.m.id, s.pengurus.auth), BadRequestException);
    });

    it('DTO: membershipId teks atau null; angka ditolak', async () => {
      assert.deepEqual(await errors(SetCountedByDto, { membershipId: null }), []);
      assert.deepEqual(await errors(SetCountedByDto, { membershipId: 'abc' }), []);
      assert.ok((await errors(SetCountedByDto, { membershipId: 5 })).length > 0);
    });
  });

  describe('8. Angka utama hanya VERIFIED', () => {
    async function campur() {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const petugas = await member(k.id, 'PETUGAS');
      const anggota = await member(k.id, 'ANGGOTA');
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 3000 });
      const base = { komunitasId: k.id, anggotaMembershipId: anggota.m.id, petugasMembershipId: petugas.m.id, weighedAt: new Date() };
      await makeDepositWithLines(prisma, { ...base, status: 'VERIFIED', lines: [{ catalogItemId: item.id, qty: 2, unitPrice: 3000 }] });
      await makeDepositWithLines(prisma, { ...base, status: 'SUBMITTED', lines: [{ catalogItemId: item.id, qty: 1, unitPrice: 5000 }] });
      return { k, pengurus, petugas };
    }

    it('detail sesi: total hanya VERIFIED, pending terpisah, jumlah setoran tetap lengkap', async () => {
      const s = await campur();
      const d = await sessions.getSessionDetail(s.k.id, todayWib(), s.pengurus.auth);
      assert.equal(d.totalWeightKg, 2);
      assert.equal(d.totalValue, 6000);
      assert.equal(d.transactionCount, 2);
      assert.equal(d.verifiedCount, 1);
      assert.equal(d.submittedCount, 1);
      assert.deepEqual(d.pending, { count: 1, weightKg: 1, pcs: 0, value: 5000, points: 0 });
      assert.equal(d.members[0].totalWeightKg, 2);
      assert.equal(d.members[0].totalValue, 6000);
      assert.equal(d.members[0].pendingCount, 1);
      assert.equal(d.members[0].pendingValue, 5000);
      assert.equal(
        d.byCode.reduce((a, b) => a + b.value, 0),
        6000
      );
    });

    it('daftar sesi + ringkasan: total VERIFIED, pending terpisah, sesi yang hanya menunggu tetap muncul', async () => {
      const s = await campur();
      const l = await sessions.listSessions(s.k.id, {}, s.pengurus.auth);
      const it0 = l.items[0];
      assert.equal(it0.totalWeightKg, 2);
      assert.equal(it0.totalValue, 6000);
      assert.equal(it0.pendingCount, 1);
      assert.equal(it0.pendingWeightKg, 1);
      assert.equal(it0.pendingValue, 5000);
      assert.equal(l.summary.totalValue, 6000);
      assert.equal(l.summary.pendingValue, 5000);
      assert.equal(l.summary.transactionCount, 2);

      // Sesi di tanggal lain yang hanya berisi SUBMITTED tetap terdaftar dengan angka utama 0.
      const item = await makeCatalogItem(prisma, { komunitasId: s.k.id, currentPrice: 1000 });
      const anggota = await member(s.k.id, 'ANGGOTA');
      await makeDepositWithLines(prisma, {
        komunitasId: s.k.id,
        anggotaMembershipId: anggota.m.id,
        petugasMembershipId: s.petugas.m.id,
        weighedAt: new Date(Date.now() - 3 * 86_400_000),
        status: 'SUBMITTED',
        lines: [{ catalogItemId: item.id, qty: 4, unitPrice: 1000 }]
      });
      const l2 = await sessions.listSessions(s.k.id, {}, s.pengurus.auth);
      const old = l2.items.find((x) => x.date !== todayWib());
      assert.ok(old);
      assert.equal(old.totalWeightKg, 0);
      assert.equal(old.pendingWeightKg, 4);
    });

    it('monthlySummary: angka utama VERIFIED, pending SUBMITTED', async () => {
      const s = await campur();
      const m = await service.monthlySummary(s.k.id);
      assert.equal(m.totalWeightKg, 2);
      assert.equal(m.transactionCount, 1);
      assert.equal(m.totalValue, 6000);
      assert.deepEqual(m.pending, { count: 1, weightKg: 1, value: 5000 });
    });

    it('GET monthly-summary: bukan staf komunitas itu ditolak 403, staf lolos', async () => {
      const k = await makeKomunitas(prisma);
      const guard = new KomunitasRoleGuard(new Reflector(), null as never);
      const ctx = (user: unknown, komunitasId: string) =>
        ({
          getHandler: () => KomunitasController.prototype.monthlySummary,
          getClass: () => KomunitasController,
          switchToHttp: () => ({ getRequest: () => ({ user, params: { komunitasId }, body: {} }) })
        }) as never;
      const anggota = await member(k.id, 'ANGGOTA');
      const lain = await makeKomunitas(prisma);
      const stafLain = await member(lain.id, 'PENGURUS');
      const petugas = await member(k.id, 'PETUGAS');
      const pengurus = await member(k.id, 'PENGURUS');
      assert.throws(() => guard.canActivate(ctx(anggota.auth, k.id)), ForbiddenException);
      assert.throws(() => guard.canActivate(ctx(stafLain.auth, k.id)), ForbiddenException);
      assert.equal(guard.canActivate(ctx(petugas.auth, k.id)), true);
      assert.equal(guard.canActivate(ctx(pengurus.auth, k.id)), true);
    });
  });

  describe('9. Ambang berat tidak lazim', () => {
    it('bawaan 50; tampil ke staf (Petugas, Pengurus) dan tidak ke Anggota/luar', async () => {
      const k = await makeKomunitas(prisma);
      const petugas = await member(k.id, 'PETUGAS');
      const pengurus = await member(k.id, 'PENGURUS');
      const anggota = await member(k.id, 'ANGGOTA');
      assert.equal(((await service.findOneForViewer(k.id, petugas.auth)) as Record<string, unknown>).unusualWeightKg, 50);
      assert.equal(((await service.findOneForViewer(k.id, pengurus.auth)) as Record<string, unknown>).unusualWeightKg, 50);
      assert.equal('unusualWeightKg' in ((await service.findOneForViewer(k.id, anggota.auth)) as object), false);
    });

    it('update menyimpan nilai baru dan mencatat audit perubahan setelan', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      await service.update(k.id, { unusualWeightKg: 75.5 } as never, pengurus.user.id);
      const row = await prisma.komunitas.findUniqueOrThrow({ where: { id: k.id } });
      assert.equal(row.unusualWeightKg, 75.5);
      const log = await prisma.auditLog.findFirstOrThrow({ where: { komunitasId: k.id, action: 'KOMUNITAS_STAFF_LIMITS_CHANGED' } });
      assert.deepEqual((log.diff as Record<string, unknown>).unusualWeightKg, { from: 50, to: 75.5 });
      assert.equal(((await service.findOneForViewer(k.id, pengurus.auth)) as Record<string, unknown>).unusualWeightKg, 75.5);
    });

    it('DTO: rentang 1..1000', async () => {
      assert.deepEqual(await errors(UpdateKomunitasDto, { unusualWeightKg: 50 }), []);
      assert.deepEqual(await errors(UpdateKomunitasDto, { unusualWeightKg: 1 }), []);
      assert.deepEqual(await errors(UpdateKomunitasDto, { unusualWeightKg: 1000 }), []);
      assert.ok((await errors(UpdateKomunitasDto, { unusualWeightKg: 0.5 })).some((m) => /minimal 1 kg/.test(m)));
      assert.ok((await errors(UpdateKomunitasDto, { unusualWeightKg: 1001 })).some((m) => /maksimal 1\.000 kg/.test(m)));
      assert.ok((await errors(UpdateKomunitasDto, { unusualWeightKg: 'banyak' })).length > 0);
    });
  });
});
