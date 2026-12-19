/**
 * Admin A2 (13 Des 2026): Komunitas, Pengguna dan peran. Daftar admin beragregat (batch, tanpa N+1), PATCH komunitas/withdraw-rule/kurs/peran
 * oleh Admin (alasan wajib + audit byAdmin + notifikasi Pengurus), alasan wajib di suspend/tolak/hapus/akun, delete-check, pulihkan,
 * pagar wilayah, buat akun komunitas, penjaga staf terakhir untuk status akun, ekspor csv/xlsx/pdf, aksi massal, detail Admin,
 * dan "non-Admin tidak berubah". Berjalan di rumahpilah_test: pnpm test:admin-a2 (lewat pembungkus). Kecamatan acak per jalan.
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import { AuthService } from '../auth/auth.service';
import { ExchangeRatesService } from '../exchange-rates/exchange-rates.service';
import { KomunitasController } from '../komunitas/komunitas.controller';
import { KomunitasService } from '../komunitas/komunitas.service';
import { NotificationsService } from '../notifications/notifications.service';
import { UsersController } from '../users/users.controller';
import { UsersService } from '../users/users.service';
import { startOfMonthWib, WIB_OFFSET_MS } from '../common/report-metrics';
import {
  authUser,
  cleanupFixtures,
  createTestPrisma,
  makeDepositWithLines,
  makeKomunitas,
  makeMembership,
  makeUser
} from '../savings/test-support';

let prisma: PrismaService;
let komunitasSvc: KomunitasService;
let ctlK: KomunitasController;
let ctlU: UsersController;
let users: UsersService;
let exchange: ExchangeRatesService;
const sfx = randomUUID().slice(0, 8);
const KEC_A = `A2-A-${sfx}`;
const KEC_B = `A2-B-${sfx}`;
const KEC_C = `A2-C-${sfx}`;
const HOUR = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms);
const wibDay = (d: Date) => new Date(d.getTime() + WIB_OFFSET_MS).toISOString().slice(0, 10);
const REASON = 'Koreksi data oleh Admin pusat';

type K = { id: string; name: string };
const track = { users: [] as string[], komunitas: [] as string[] };
let superAdmin: ReturnType<typeof authUser>;
let adminA: ReturnType<typeof authUser>;
let adminNoScope: ReturnType<typeof authUser>;
let kA: K; // perhatian: setoran menunggu > 48 jam
let kA2: K; // perhatian: tanpa staf aktif
let kA3: K; // bersih
let kA4: K; // disuspend, mode RUPIAH
let kB: K;
let pengurusA: { user: string; auth: ReturnType<typeof authUser>; membershipId: string };
let petugasA: { user: string; auth: ReturnType<typeof authUser>; membershipId: string };
let anggotaA: { user: string; membershipId: string };

async function admin(role: 'SUPER_ADMIN' | 'REGIONAL_ADMIN', regionScope?: string) {
  const u = await makeUser(prisma);
  await prisma.globalRoleAssignment.create({ data: { userId: u.id, role, regionScope: regionScope ?? null } });
  track.users.push(u.id);
  return authUser(u.id, [], role);
}

async function approved(kecamatan: string, extra: Record<string, unknown> = {}): Promise<K> {
  const k = await makeKomunitas(prisma);
  await prisma.komunitas.update({ where: { id: k.id }, data: { kecamatan, verificationStatus: 'APPROVED', ...extra } });
  track.komunitas.push(k.id);
  return { id: k.id, name: k.name };
}

async function staff(komunitasId: string, role: 'PENGURUS' | 'PETUGAS' | 'ANGGOTA') {
  const u = await makeUser(prisma);
  const m = await makeMembership(prisma, u.id, komunitasId, role);
  return { user: u.id, membershipId: m.id, auth: authUser(u.id, [{ membershipId: m.id, komunitasId, role }]) };
}

const adminNotices = (userId: string) =>
  prisma.notification.findMany({ where: { userId, title: 'Admin mengubah data komunitas' }, orderBy: { createdAt: 'asc' } });
const lastAudit = (komunitasId: string, action: string) =>
  prisma.auditLog.findFirst({ where: { komunitasId, action }, orderBy: { createdAt: 'desc' } });
const diffOf = (log: { diff: unknown } | null) => (log?.diff ?? {}) as Record<string, unknown>;

/** Pembungkus prisma yang menghitung pemanggilan kueri (delegate model + $queryRaw), untuk membuktikan tanpa N+1. */
function countingPrisma(real: PrismaService): { proxy: PrismaService; count: () => number; reset: () => void } {
  let n = 0;
  const wrapDelegate = (d: object) =>
    new Proxy(d, {
      get(t, p, r) {
        const v = Reflect.get(t, p, r);
        return typeof v === 'function'
          ? (...a: unknown[]) => {
              n += 1;
              return (v as (...x: unknown[]) => unknown).apply(t, a);
            }
          : v;
      }
    });
  const proxy = new Proxy(real as object, {
    get(t, p, r) {
      const v = Reflect.get(t, p, r);
      if (p === '$queryRaw') {
        return (...a: unknown[]) => {
          n += 1;
          return (v as (...x: unknown[]) => unknown).apply(t, a);
        };
      }
      return typeof v === 'object' && v !== null && typeof p === 'string' && !p.startsWith('$') ? wrapDelegate(v) : v;
    }
  }) as unknown as PrismaService;
  return { proxy, count: () => n, reset: () => (n = 0) };
}

before(async () => {
  prisma = await createTestPrisma();
  const auth = new AuthService(prisma, null as never, null as never, null as never, null as never);
  const notif = new NotificationsService(prisma);
  komunitasSvc = new KomunitasService(prisma, auth, notif, null as never);
  users = new UsersService(prisma, auth);
  exchange = new ExchangeRatesService(prisma);
  ctlK = new KomunitasController(komunitasSvc, null as never);
  ctlU = new UsersController(users, komunitasSvc);

  kA = await approved(KEC_A);
  kA2 = await approved(KEC_A);
  kA3 = await approved(KEC_A);
  kA4 = await approved(KEC_A, { suspendedAt: new Date(), rewardDisplay: 'RUPIAH' });
  kB = await approved(KEC_B);
  pengurusA = await staff(kA.id, 'PENGURUS');
  petugasA = await staff(kA.id, 'PETUGAS');
  const ang = await staff(kA.id, 'ANGGOTA');
  anggotaA = { user: ang.user, membershipId: ang.membershipId };
  await staff(kA3.id, 'PENGURUS');
  await staff(kA4.id, 'PENGURUS');
  const petugasB = await staff(kB.id, 'PETUGAS');
  const anggotaB = await staff(kB.id, 'ANGGOTA');

  const dep = (k: K, petugas: string, anggota: string, qty: number, status: 'SUBMITTED' | 'VERIFIED', weighedAt: Date) =>
    makeDepositWithLines(prisma, {
      komunitasId: k.id,
      petugasMembershipId: petugas,
      anggotaMembershipId: anggota,
      lines: [{ catalogItemId: null, qty, unitPrice: 1000 }],
      weighedAt,
      status
    });
  await dep(kA, petugasA.membershipId, anggotaA.membershipId, 10, 'VERIFIED', new Date());
  const old = await dep(kA, petugasA.membershipId, anggotaA.membershipId, 5, 'SUBMITTED', new Date());
  await prisma.wasteTransaction.update({ where: { id: old.id }, data: { createdAt: ago(72 * HOUR) } });
  // Setoran bulan lalu (menurut WIB): tidak masuk periode bawaan.
  await dep(kA, petugasA.membershipId, anggotaA.membershipId, 7, 'VERIFIED', new Date(startOfMonthWib().getTime() - 2 * 24 * HOUR));
  await dep(kB, petugasB.membershipId, anggotaB.membershipId, 99, 'VERIFIED', new Date());

  superAdmin = await admin('SUPER_ADMIN');
  adminA = await admin('REGIONAL_ADMIN', KEC_A);
  adminNoScope = await admin('REGIONAL_ADMIN');
});

after(async () => {
  if (!prisma) return;
  const kecs = [KEC_A, KEC_B, KEC_C];
  const kIds = (await prisma.komunitas.findMany({ where: { kecamatan: { in: kecs } }, select: { id: true } })).map((k) => k.id);
  // Akun yang dibuat lewat service (tidak dilacak fixture): keanggotaan di komunitas uji + pengguna dengan email domain uji.
  const made = await prisma.user.findMany({ where: { email: { endsWith: `@a2-${sfx}.test` } }, select: { id: true } });
  const madeIds = made.map((u) => u.id);
  await prisma.auditLog.deleteMany({
    where: { OR: [{ komunitasId: { in: kIds } }, { actorId: { in: [...track.users, ...madeIds] } }, { entityId: { in: madeIds } }] }
  });
  await prisma.notification.deleteMany({ where: { userId: { in: madeIds } } });
  await prisma.exchangeRate.deleteMany({ where: { komunitasId: { in: kIds } } });
  await prisma.pointsLedgerEntry.deleteMany({ where: { membership: { komunitasId: { in: kIds } } } });
  await prisma.savingsLedgerEntry.deleteMany({ where: { membership: { komunitasId: { in: kIds } } } });
  await prisma.komunitasMembership.deleteMany({ where: { userId: { in: madeIds } } });
  await prisma.user.deleteMany({ where: { id: { in: madeIds } } });
  await prisma.globalRoleAssignment.deleteMany({ where: { userId: { in: track.users } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('1. GET /komunitas versi Admin', () => {
  it('agregat per baris: berat, setoran, menunggu > 48 jam, tanpa staf, attention (bawaan bulan ini WIB)', async () => {
    const r = await komunitasSvc.list({ adminActorId: adminA.id, pageSize: 100 });
    const byId = new Map(r.items.map((i) => [i.id, i as Record<string, unknown>]));
    assert.equal(r.total, 4);
    assert.ok(!byId.has(kB.id), 'komunitas wilayah lain tidak terlihat');
    const a = byId.get(kA.id)!;
    assert.equal(a.weightKg, 15);
    assert.equal(a.depositCount, 2, 'setoran bulan lalu tidak ikut');
    assert.equal(a.pendingCount, 1);
    assert.equal(a.pendingOlderThan48h, 1);
    assert.equal(a.noActiveStaff, false);
    assert.equal(a.attention, true);
    assert.equal(a.memberCount, 3);
    assert.equal(byId.get(kA2.id)!.noActiveStaff, true);
    assert.equal(byId.get(kA2.id)!.attention, true);
    assert.equal(byId.get(kA3.id)!.attention, false);
    assert.equal(byId.get(kA4.id)!.attention, true, 'disuspend = perlu perhatian');
    const period = (r as unknown as { period: { dateFrom: string; dateTo: string } }).period;
    assert.equal(period.dateFrom, wibDay(startOfMonthWib()));
  });

  it('dateFrom/dateTo mengubah periode agregat; format salah 400; terbalik 400', async () => {
    const from = wibDay(new Date(startOfMonthWib().getTime() - 3 * 24 * HOUR));
    const r = await komunitasSvc.list({ adminActorId: adminA.id, pageSize: 100, dateFrom: from });
    const a = r.items.find((i) => i.id === kA.id) as Record<string, unknown>;
    assert.equal(a.weightKg, 22);
    assert.equal(a.depositCount, 3);
    await assert.rejects(komunitasSvc.list({ adminActorId: adminA.id, dateFrom: '13/12/2026' }), BadRequestException);
    await assert.rejects(komunitasSvc.list({ adminActorId: adminA.id, dateFrom: '2026-12-10', dateTo: '2026-12-01' }), BadRequestException);
  });

  it('filter attention, rewardDisplay (dan nilai salah 400)', async () => {
    const yes = await komunitasSvc.list({ adminActorId: adminA.id, pageSize: 100, attention: 'true' });
    assert.deepEqual(new Set(yes.items.map((i) => i.id)), new Set([kA.id, kA2.id, kA4.id]));
    assert.equal(yes.total, 3);
    const no = await komunitasSvc.list({ adminActorId: adminA.id, pageSize: 100, attention: 'false' });
    assert.deepEqual(
      no.items.map((i) => i.id),
      [kA3.id]
    );
    const rp = await komunitasSvc.list({ adminActorId: adminA.id, pageSize: 100, rewardDisplay: 'RUPIAH' });
    assert.deepEqual(
      rp.items.map((i) => i.id),
      [kA4.id]
    );
    await assert.rejects(komunitasSvc.list({ adminActorId: adminA.id, rewardDisplay: 'XX' }), BadRequestException);
  });

  it('sort menurut agregat (weightKg) dan halaman dipotong setelah urut; sort DB tetap bekerja', async () => {
    const desc = await komunitasSvc.list({ adminActorId: adminA.id, pageSize: 100, sortBy: 'weightKg', sortOrder: 'desc' });
    assert.equal(desc.items[0].id, kA.id);
    const asc = await komunitasSvc.list({ adminActorId: adminA.id, pageSize: 100, sortBy: 'weightKg', sortOrder: 'asc' });
    assert.equal(asc.items[asc.items.length - 1].id, kA.id);
    const p1 = await komunitasSvc.list({ adminActorId: adminA.id, pageSize: 2, page: 1, sortBy: 'depositCount', sortOrder: 'desc' });
    const p2 = await komunitasSvc.list({ adminActorId: adminA.id, pageSize: 2, page: 2, sortBy: 'depositCount', sortOrder: 'desc' });
    assert.equal(p1.items.length, 2);
    assert.equal(p2.items.length, 2);
    assert.equal(p1.total, 4);
    assert.equal(p1.items[0].id, kA.id);
    const byName = await komunitasSvc.list({ adminActorId: adminA.id, pageSize: 100, sortBy: 'name', sortOrder: 'asc' });
    assert.deepEqual(
      byName.items.map((i) => i.name),
      [...byName.items.map((i) => i.name)].sort()
    );
  });

  it('tanpa N+1: jumlah kueri sama untuk 4 dan 9 komunitas', async () => {
    for (let i = 0; i < 5; i++) await approved(KEC_C);
    const c = countingPrisma(prisma);
    const auth = new AuthService(c.proxy, null as never, null as never, null as never, null as never);
    const svc = new KomunitasService(c.proxy, auth, null as never, null as never);
    await svc.list({ adminActorId: superAdmin.id, kecamatan: KEC_A, pageSize: 100 });
    const small = c.count();
    c.reset();
    await svc.list({ adminActorId: superAdmin.id, kecamatan: KEC_C, pageSize: 100 });
    const big = c.count();
    assert.equal(big, small, `kueri ${small} vs ${big}`);
    assert.ok(small <= 10, `jumlah kueri tetap kecil (${small})`);
    c.reset();
    await svc.list({ adminActorId: superAdmin.id, kecamatan: KEC_C, pageSize: 100, attention: 'true', sortBy: 'weightKg' });
    assert.ok(c.count() <= 10);
  });

  it('Admin Wilayah tanpa wilayah 403; non-Admin (publicOnly) bentuk lama tanpa agregat', async () => {
    await assert.rejects(komunitasSvc.list({ adminActorId: adminNoScope.id }), ForbiddenException);
    const pub = await komunitasSvc.list({ publicOnly: true, kecamatan: KEC_A, pageSize: 100 });
    assert.ok(pub.items.length >= 3);
    for (const it of pub.items) {
      assert.ok(!('weightKg' in it) && !('attention' in it));
      assert.ok('memberCount' in it);
    }
    assert.ok(!('period' in pub));
  });

  it('attention() lama konsisten dengan filter attention=true (APPROVED, tidak disuspend dihitung ulang)', async () => {
    const old = await komunitasSvc.attention(adminA.id);
    const ids = new Set(old.items.map((i) => i.komunitasId));
    const neu = await komunitasSvc.list({ adminActorId: adminA.id, pageSize: 100, attention: 'true' });
    assert.deepEqual(new Set(neu.items.map((i) => i.id)), ids);
  });
});

describe('11. detail komunitas untuk Admin', () => {
  it('Admin sewilayah: ringkasan bulan ini + ambang anomali efektif + staf; di luar wilayah hanya profil publik', async () => {
    const d = (await komunitasSvc.findOneForViewer(kA.id, adminA)) as Record<string, any>;
    assert.equal(d.ringkasan.weightKg, 15);
    assert.equal(d.ringkasan.depositCount, 2);
    assert.equal(d.ringkasan.pendingOlderThan48h, 1);
    assert.equal(d.ringkasan.attention, true);
    assert.equal(d.pengurusCount, 1);
    assert.equal(typeof d.anomalyEffective.unusualWeightKg, 'number');
    assert.ok('maxPetugas' in d && 'eventPointsMax' in d && 'withdrawMinDeposits' in d && 'rewardDisplay' in d);
    const out = (await komunitasSvc.findOneForViewer(kB.id, adminA)) as Record<string, unknown>;
    assert.ok(!('ringkasan' in out));
    const asPengurus = (await komunitasSvc.findOneForViewer(kA.id, pengurusA.auth)) as Record<string, unknown>;
    assert.ok(!('ringkasan' in asPengurus), 'Pengurus tidak berubah');
    // Tab Anggota dan Riwayat memakai endpoint yang sudah ada; admin dalam wilayah boleh membacanya.
    const members = await komunitasSvc.listMembers(kA.id, undefined, 1, 50);
    assert.ok(members.total >= 3);
    assert.ok(Array.isArray(await komunitasSvc.listNameHistory(kA.id)));
    assert.ok(Array.isArray(await komunitasSvc.listFacilityHistory(kA.id)));
  });
});

describe('2. PATCH /komunitas/:id oleh Admin', () => {
  it('Admin tanpa alasan 400; alasan pendek 400; dengan alasan: simpan, audit byAdmin+alasan+diff, Pengurus diberi tahu', async () => {
    const before = await komunitasSvc.findOne(kA.id);
    await assert.rejects(async () => ctlK.update(kA.id, { description: 'Baru' } as never, adminA), BadRequestException);
    await assert.rejects(async () => ctlK.update(kA.id, { description: 'Baru', reason: 'abc' } as never, adminA), BadRequestException);
    assert.equal((await komunitasSvc.findOne(kA.id)).description, before.description, 'tidak ada yang tersimpan tanpa alasan');
    const noticeBefore = (await adminNotices(pengurusA.user)).length;
    await ctlK.update(kA.id, { description: 'Deskripsi dari Admin', backdateLimitDays: 20, reason: REASON } as never, adminA);
    const after = await komunitasSvc.findOne(kA.id);
    assert.equal(after.description, 'Deskripsi dari Admin');
    assert.equal(after.backdateLimitDays, 20);
    const limits = diffOf(await lastAudit(kA.id, 'KOMUNITAS_STAFF_LIMITS_CHANGED'));
    assert.deepEqual(limits.backdateLimitDays, { from: before.backdateLimitDays, to: 20 });
    assert.equal(limits.byAdmin, true);
    assert.equal(limits.reason, REASON);
    const prof = diffOf(await lastAudit(kA.id, 'KOMUNITAS_PROFILE_UPDATED'));
    assert.deepEqual(prof.description, { from: before.description, to: 'Deskripsi dari Admin' });
    assert.equal(prof.byAdmin, true);
    const notices = await adminNotices(pengurusA.user);
    assert.equal(notices.length, noticeBefore + 1);
    assert.ok(notices[notices.length - 1].body.includes(REASON));
  });

  it('eventPointsMax: hanya Admin; Pengurus ditolak 403 dengan pesan jelas', async () => {
    await assert.rejects(
      async () => ctlK.update(kA.id, { eventPointsMax: 50 } as never, pengurusA.auth),
      (e: unknown) => {
        assert.ok(e instanceof ForbiddenException);
        assert.match((e as Error).message, /hanya dapat diubah Admin/);
        return true;
      }
    );
    // Lapis kedua di service bila pemanggil membawa actor non-Admin.
    await assert.rejects(komunitasSvc.update(kA.id, { eventPointsMax: 50 } as never, pengurusA.user, pengurusA.auth), ForbiddenException);
    await ctlK.update(kA.id, { eventPointsMax: 77, reason: REASON } as never, adminA);
    assert.equal((await komunitasSvc.findOne(kA.id)).eventPointsMax, 77);
    const limits = diffOf(await lastAudit(kA.id, 'KOMUNITAS_STAFF_LIMITS_CHANGED'));
    assert.deepEqual(limits.eventPointsMax, { from: 100, to: 77 });
  });

  it('non-Admin tidak berubah: Pengurus tanpa alasan tetap berhasil, audit tanpa byAdmin, tanpa notifikasi Admin', async () => {
    const noticeBefore = (await adminNotices(pengurusA.user)).length;
    await ctlK.update(kA.id, { correctionLimitDays: 9, reason: 'diabaikan untuk Pengurus' } as never, pengurusA.auth);
    assert.equal((await komunitasSvc.findOne(kA.id)).correctionLimitDays, 9);
    const limits = diffOf(await lastAudit(kA.id, 'KOMUNITAS_STAFF_LIMITS_CHANGED'));
    assert.ok(!('byAdmin' in limits) && !('reason' in limits));
    assert.equal((await adminNotices(pengurusA.user)).length, noticeBefore);
  });

  it('withdraw-rule: Admin wajib alasan, audit from/to + byAdmin, Pengurus diberi tahu; Petugas tetap 403; Pengurus tidak berubah', async () => {
    await assert.rejects(komunitasSvc.updateWithdrawRule(kA.id, { withdrawMinDeposits: 3 }, adminA), BadRequestException);
    const noticeBefore = (await adminNotices(pengurusA.user)).length;
    const ok = await komunitasSvc.updateWithdrawRule(kA.id, { withdrawMinDeposits: 3, reason: REASON }, adminA);
    assert.deepEqual({ changed: ok.changed, to: ok.withdrawMinDeposits }, { changed: true, to: 3 });
    const log = diffOf(await lastAudit(kA.id, 'KOMUNITAS_WITHDRAW_RULE_CHANGED'));
    assert.deepEqual(
      { from: log.from, to: log.to, byAdmin: log.byAdmin, reason: log.reason },
      { from: 7, to: 3, byAdmin: true, reason: REASON }
    );
    assert.equal((await adminNotices(pengurusA.user)).length, noticeBefore + 1);
    await assert.rejects(komunitasSvc.updateWithdrawRule(kA.id, { withdrawMinDeposits: 4 }, petugasA.auth), ForbiddenException);
    await komunitasSvc.updateWithdrawRule(kA.id, { withdrawMinDeposits: 5 }, pengurusA.auth);
    const pLog = diffOf(await lastAudit(kA.id, 'KOMUNITAS_WITHDRAW_RULE_CHANGED'));
    assert.ok(!('byAdmin' in pLog));
    assert.equal((await adminNotices(pengurusA.user)).length, noticeBefore + 1);
  });

  it('PUT exchange-rates/:month: Admin wajib alasan, audit lama→baru, Pengurus diberi tahu; Pengurus tidak berubah', async () => {
    const month = wibDay(new Date()).slice(0, 7);
    await assert.rejects(exchange.set(kA.id, month, 1200, adminA.id, undefined, adminA), BadRequestException);
    await exchange.set(kA.id, month, 1000, pengurusA.user, undefined, pengurusA.auth);
    assert.ok(!('byAdmin' in diffOf(await lastAudit(kA.id, 'EXCHANGE_RATE_SET'))));
    const noticeBefore = (await adminNotices(pengurusA.user)).length;
    await exchange.set(kA.id, month, 1200, adminA.id, undefined, adminA, REASON);
    const log = diffOf(await lastAudit(kA.id, 'EXCHANGE_RATE_SET'));
    assert.deepEqual(log.from, { rupiahPerPoint: 1000, pointRatePercent: 10 });
    assert.deepEqual(log.to, { rupiahPerPoint: 1200, pointRatePercent: 10 });
    assert.equal(log.byAdmin, true);
    assert.equal(log.reason, REASON);
    assert.equal((await adminNotices(pengurusA.user)).length, noticeBefore + 1);
  });

  it('members/:mid/role dan /status oleh Admin: alasan wajib, audit byAdmin, notifikasi; Pengurus tidak berubah', async () => {
    const dto = { role: 'PETUGAS' } as never;
    await assert.rejects(komunitasSvc.changeMemberRole(kA.id, anggotaA.membershipId, dto, adminA), BadRequestException);
    const noticeBefore = (await adminNotices(pengurusA.user)).length;
    const res = await komunitasSvc.changeMemberRole(kA.id, anggotaA.membershipId, { role: 'PETUGAS', reason: REASON }, adminA);
    assert.equal(res.role, 'PETUGAS');
    const log = diffOf(await lastAudit(kA.id, 'KOMUNITAS_MEMBER_ROLE_CHANGED'));
    assert.deepEqual(log.role, { from: 'ANGGOTA', to: 'PETUGAS' });
    assert.equal(log.byAdmin, true);
    assert.equal((await adminNotices(pengurusA.user)).length, noticeBefore + 1);
    // Pengurus: alasan opsional, tanpa byAdmin.
    await komunitasSvc.changeMemberRole(kA.id, anggotaA.membershipId, { role: 'ANGGOTA' }, pengurusA.auth);
    assert.ok(!('byAdmin' in diffOf(await lastAudit(kA.id, 'KOMUNITAS_MEMBER_ROLE_CHANGED'))));

    const petugasRow = await prisma.komunitasMembership.findFirstOrThrow({
      where: { userId: anggotaA.user, komunitasId: kA.id, role: 'PETUGAS' }
    });
    // Status: perubahan oleh Admin wajib beralasan; nilai yang sama tidak mengubah apa pun dan tidak minta alasan.
    assert.equal(petugasRow.status, 'INACTIVE');
    await assert.rejects(komunitasSvc.updateMemberStatus(kA.id, petugasRow.id, { status: 'ACTIVE' }, adminA), BadRequestException);
    await komunitasSvc.updateMemberStatus(kA.id, petugasRow.id, { status: 'ACTIVE', reason: REASON }, adminA);
    const sLog = diffOf(await lastAudit(kA.id, 'KOMUNITAS_MEMBER_STATUS_CHANGED'));
    assert.deepEqual(
      { status: sLog.status, byAdmin: sLog.byAdmin, reason: sLog.reason },
      { status: { from: 'INACTIVE', to: 'ACTIVE' }, byAdmin: true, reason: REASON }
    );
    assert.equal((await adminNotices(pengurusA.user)).length, noticeBefore + 2);
    await komunitasSvc.updateMemberStatus(kA.id, petugasRow.id, { status: 'ACTIVE' }, adminA);
  });
});

describe('3. alasan wajib + notifikasi: suspend, unsuspend, tolak verifikasi, hapus komunitas', () => {
  it('suspend/unsuspend: tanpa alasan 400; dengan alasan: audit byAdmin, Pengurus diberi tahu beserta alasan', async () => {
    const k = await approved(KEC_A);
    const peng = await staff(k.id, 'PENGURUS');
    await assert.rejects(komunitasSvc.suspend(k.id, {}, adminA), BadRequestException);
    await assert.rejects(komunitasSvc.suspend(k.id, { reason: 'abc' }, adminA), BadRequestException);
    await komunitasSvc.suspend(k.id, { reason: REASON }, adminA);
    const log = diffOf(await lastAudit(k.id, 'KOMUNITAS_SUSPEND'));
    assert.deepEqual({ reason: log.reason, byAdmin: log.byAdmin }, { reason: REASON, byAdmin: true });
    const n1 = await adminNotices(peng.user);
    assert.equal(n1.length, 1);
    assert.ok(n1[0].body.includes(REASON));
    await assert.rejects(komunitasSvc.unsuspend(k.id, adminA), BadRequestException);
    await komunitasSvc.unsuspend(k.id, adminA, 'Masalah sudah selesai');
    assert.equal(diffOf(await lastAudit(k.id, 'KOMUNITAS_UNSUSPEND')).reason, 'Masalah sudah selesai');
    assert.equal((await adminNotices(peng.user)).length, 2);
  });

  it('tolak verifikasi: alasan 5..300 untuk Admin, Pengurus/pendaftar dinotifikasi penolakan; setuju tanpa alasan tetap bisa', async () => {
    const k = await makeKomunitas(prisma);
    await prisma.komunitas.update({ where: { id: k.id }, data: { kecamatan: KEC_A, verificationStatus: 'PENDING' } });
    track.komunitas.push(k.id);
    const peng = await staff(k.id, 'PENGURUS');
    await assert.rejects(komunitasSvc.verify(k.id, { status: 'REJECTED' }, adminA), BadRequestException);
    await assert.rejects(komunitasSvc.verify(k.id, { status: 'REJECTED', note: 'abc' }, adminA), BadRequestException);
    await komunitasSvc.verify(k.id, { status: 'REJECTED', note: 'Dokumen tidak lengkap' }, adminA);
    const log = diffOf(await lastAudit(k.id, 'KOMUNITAS_VERIFICATION_CHANGED'));
    assert.equal(log.byAdmin, true);
    const n = await prisma.notification.findMany({ where: { userId: peng.user, title: 'Pendaftaran komunitas ditolak' } });
    assert.equal(n.length, 1);
    assert.ok(n[0].body.includes('Dokumen tidak lengkap'));
    await komunitasSvc.verify(k.id, { status: 'REVIEW' }, adminA); // bukan penolakan: tanpa alasan tetap diizinkan
  });

  it('hapus komunitas: hanya Super Admin; alasan wajib; Pengurus diberi tahu; keanggotaan dinonaktifkan dan id tercatat di audit', async () => {
    const k = await approved(KEC_A);
    const peng = await staff(k.id, 'PENGURUS');
    const ang = await staff(k.id, 'ANGGOTA');
    await assert.rejects(komunitasSvc.softDelete(k.id, { reason: REASON }, adminA), ForbiddenException);
    await assert.rejects(komunitasSvc.softDelete(k.id, {}, superAdmin), BadRequestException);
    await komunitasSvc.softDelete(k.id, { reason: REASON }, superAdmin);
    const log = diffOf(await lastAudit(k.id, 'KOMUNITAS_SOFT_DELETE'));
    assert.equal(log.byAdmin, true);
    assert.deepEqual(new Set(log.membershipIds as string[]), new Set([peng.membershipId, ang.membershipId]));
    const n = await adminNotices(peng.user);
    assert.equal(n.length, 1);
    assert.ok(n[0].body.includes(REASON));
    // Anggota biasa tetap menerima teks umum; Pengurus tidak menerima ganda.
    assert.equal(await prisma.notification.count({ where: { userId: peng.user, title: 'Komunitas dinonaktifkan' } }), 0);
    assert.equal(await prisma.notification.count({ where: { userId: ang.user, title: 'Komunitas dinonaktifkan' } }), 1);
  });
});

describe('4. GET /komunitas/:id/delete-check', () => {
  it('syarat saldo tabungan, saldo poin, pesanan aktif, dan hak Super Admin', async () => {
    const k = await approved(KEC_A);
    const ang = await staff(k.id, 'ANGGOTA');
    const clean = await ctlK.deleteCheck(k.id, superAdmin);
    assert.equal(clean.bisaDihapus, true);
    assert.deepEqual(
      clean.syarat.map((s) => s.kode),
      ['HAK_SUPER_ADMIN', 'SALDO_TABUNGAN', 'SALDO_POIN', 'PESANAN_AKTIF']
    );
    assert.ok(clean.syarat.every((s) => s.ok && 'label' in s && 'nilai' in s));
    await prisma.savingsLedgerEntry.create({ data: { membershipId: ang.membershipId, type: 'SETORAN', amount: 5000, balanceAfter: 5000 } });
    await prisma.pointsLedgerEntry.create({
      data: { membershipId: ang.membershipId, type: 'EARN', points: 40, balanceAfter: 40, description: 'uji' }
    });
    const dirty = await ctlK.deleteCheck(k.id, superAdmin);
    assert.equal(dirty.bisaDihapus, false);
    const sav = dirty.syarat.find((s) => s.kode === 'SALDO_TABUNGAN')!;
    const pts = dirty.syarat.find((s) => s.kode === 'SALDO_POIN')!;
    assert.deepEqual({ ok: sav.ok, nilai: sav.nilai }, { ok: false, nilai: 1 });
    assert.deepEqual({ ok: pts.ok, nilai: pts.nilai }, { ok: false, nilai: 1 });
    await assert.rejects(komunitasSvc.softDelete(k.id, { reason: REASON }, superAdmin), /saldo tabungan/);
    // Admin Wilayah sewilayah boleh membaca, tetapi tidak boleh menghapus; di luar wilayah 403.
    const asScoped = await ctlK.deleteCheck(kA3.id, adminA);
    assert.equal(asScoped.bisaDihapus, false);
    assert.equal(asScoped.syarat.find((s) => s.kode === 'HAK_SUPER_ADMIN')!.ok, false);
    await assert.rejects(async () => ctlK.deleteCheck(kB.id, adminA), ForbiddenException);
    await assert.rejects(async () => ctlK.deleteCheck('tidak-ada', superAdmin), NotFoundException);
  });
});

describe('5. POST /komunitas/:id/restore', () => {
  it('Super Admin memulihkan dalam 30 hari (anggota aktif lagi); Admin Wilayah 403; lewat 30 hari 400; tak terhapus 404', async () => {
    const k = await approved(KEC_A);
    const peng = await staff(k.id, 'PENGURUS');
    await komunitasSvc.softDelete(k.id, { reason: REASON }, superAdmin);
    await assert.rejects(async () => ctlK.restore(k.id, adminA, { reason: REASON }), ForbiddenException);
    const res = await ctlK.restore(k.id, superAdmin, { reason: REASON });
    assert.deepEqual(res, { restored: true, membershipsRestored: 1 });
    const row = await prisma.komunitas.findUniqueOrThrow({ where: { id: k.id } });
    assert.equal(row.deletedAt, null);
    assert.equal((await prisma.komunitasMembership.findUniqueOrThrow({ where: { id: peng.membershipId } })).status, 'ACTIVE');
    assert.equal(diffOf(await lastAudit(k.id, 'KOMUNITAS_RESTORE')).byAdmin, true);
    await assert.rejects(async () => ctlK.restore(k.id, superAdmin, {}), NotFoundException);

    const old = await approved(KEC_A);
    await komunitasSvc.softDelete(old.id, { reason: REASON }, superAdmin);
    await prisma.komunitas.update({ where: { id: old.id }, data: { deletedAt: ago(31 * 24 * HOUR) } });
    await assert.rejects(async () => ctlK.restore(old.id, superAdmin, {}), BadRequestException);
    await assert.rejects(async () => ctlK.restore(old.id, superAdmin, { reason: 'x' }), BadRequestException);
    await assert.rejects(async () => ctlK.restore(old.id, adminNoScope, {}), ForbiddenException);
  });
});

describe('6. pagar wilayah: komunitas terhapus dan pendaftaran', () => {
  it('GET /komunitas/deleted hanya Super Admin (Admin Wilayah dan tanpa wilayah 403)', async () => {
    await komunitasSvc.listDeleted(superAdmin, { pageSize: 5 });
    await assert.rejects(komunitasSvc.listDeleted(adminA, { pageSize: 5 }), ForbiddenException);
    await assert.rejects(komunitasSvc.listDeleted(adminNoScope, { pageSize: 5 }), ForbiddenException);
  });

  it('POST /komunitas/register oleh Admin Wilayah: kecamatan di luar wilayah 403, Admin tanpa wilayah 403', async () => {
    const dto = {
      komunitasName: 'Uji Daftar',
      kecamatan: KEC_B,
      kelurahan: 'X',
      address: 'Y',
      contactName: 'N',
      contactPhone: '0812',
      email: `a@a2-${sfx}.test`,
      password: 'rahasia1',
      facilities: []
    };
    await assert.rejects(komunitasSvc.register(dto as never, adminA), (e: unknown) => e instanceof ForbiddenException);
    await assert.rejects(komunitasSvc.register(dto as never, adminNoScope), ForbiddenException);
    assert.equal(await prisma.user.count({ where: { email: dto.email } }), 0, 'tidak ada akun dibuat');
  });
});

describe('7. POST /users/community-account', () => {
  const mail = (p: string) => `${p}-${randomUUID().slice(0, 6)}@a2-${sfx}.test`;

  it('membuat akun dengan wajib ganti sandi; PENGURUS otomatis juga ANGGOTA; audit tanpa sandi', async () => {
    const k = await approved(KEC_A, { maxPengurus: 5 });
    const res = await ctlU.createCommunityAccount(
      { name: 'Budi Uji', email: mail('budi'), komunitasId: k.id, role: 'PENGURUS', initialPassword: 'SandiAwal-123' },
      adminA
    );
    assert.equal(res.mustChangePassword, true);
    const u = await prisma.user.findUniqueOrThrow({ where: { id: res.userId }, include: { memberships: true } });
    assert.equal(u.mustChangePassword, true);
    assert.notEqual(u.passwordHash, 'SandiAwal-123');
    assert.deepEqual(new Set(u.memberships.map((m) => m.role)), new Set(['PENGURUS', 'ANGGOTA']));
    const log = await lastAudit(k.id, 'ADMIN_COMMUNITY_ACCOUNT_CREATED');
    assert.ok(log);
    assert.ok(!JSON.stringify(log!.diff).includes('SandiAwal-123'));
    assert.equal(diffOf(log).byAdmin, true);
    const ang = await ctlU.createCommunityAccount(
      { name: 'Ani', email: mail('ani'), komunitasId: k.id, role: 'ANGGOTA', initialPassword: 'SandiAwal-123' },
      adminA
    );
    assert.equal(await prisma.komunitasMembership.count({ where: { userId: ang.userId } }), 1);
  });

  it('kuota staf dihormati (409), email ganda 400, di luar wilayah 403, komunitas tak ada 404', async () => {
    const k = await approved(KEC_A, { maxPetugas: 1 });
    await ctlU.createCommunityAccount(
      { name: 'P1', email: mail('p1'), komunitasId: k.id, role: 'PETUGAS', initialPassword: 'SandiAwal-123' },
      adminA
    );
    await assert.rejects(
      ctlU.createCommunityAccount(
        { name: 'P2', email: mail('p2'), komunitasId: k.id, role: 'PETUGAS', initialPassword: 'SandiAwal-123' },
        adminA
      ),
      ConflictException
    );
    const dupe = mail('dupe');
    await ctlU.createCommunityAccount(
      { name: 'D1', email: dupe, komunitasId: k.id, role: 'ANGGOTA', initialPassword: 'SandiAwal-123' },
      adminA
    );
    await assert.rejects(
      ctlU.createCommunityAccount(
        { name: 'D2', email: dupe.toUpperCase(), komunitasId: k.id, role: 'ANGGOTA', initialPassword: 'SandiAwal-123' },
        adminA
      ),
      BadRequestException
    );
    await assert.rejects(
      ctlU.createCommunityAccount(
        { name: 'X', email: mail('x'), komunitasId: kB.id, role: 'ANGGOTA', initialPassword: 'SandiAwal-123' },
        adminA
      ),
      ForbiddenException
    );
    await assert.rejects(
      ctlU.createCommunityAccount(
        { name: 'X', email: mail('y'), komunitasId: 'tidak-ada', role: 'ANGGOTA', initialPassword: 'SandiAwal-123' },
        superAdmin
      ),
      NotFoundException
    );
    await assert.rejects(
      ctlU.createCommunityAccount(
        { name: 'X', email: mail('z'), komunitasId: kA.id, role: 'ANGGOTA', initialPassword: 'SandiAwal-123' },
        adminNoScope
      ),
      ForbiddenException
    );
  });
});

describe('3b/8. akun pengguna: alasan wajib, notifikasi, penjaga staf terakhir', () => {
  it('PATCH users/:id/status: alasan wajib; audit byAdmin; Pengurus komunitas diberi tahu', async () => {
    const k = await approved(KEC_A);
    const p1 = await staff(k.id, 'PENGURUS');
    await staff(k.id, 'PENGURUS');
    const ang = await staff(k.id, 'ANGGOTA');
    await assert.rejects(async () => ctlU.updateStatus(ang.user, { status: 'SUSPENDED' } as never, adminA), BadRequestException);
    await assert.rejects(
      async () => ctlU.updateStatus(ang.user, { status: 'SUSPENDED', reason: 'abc' } as never, adminA),
      BadRequestException
    );
    const res = await ctlU.updateStatus(ang.user, { status: 'SUSPENDED', reason: REASON } as never, adminA);
    assert.equal(res.status, 'SUSPENDED');
    const log = await prisma.auditLog.findFirst({ where: { entityId: ang.user, action: 'ADMIN_USER_STATUS_UPDATE' } });
    assert.deepEqual({ reason: diffOf(log).reason, byAdmin: diffOf(log).byAdmin }, { reason: REASON, byAdmin: true });
    const n = await adminNotices(p1.user);
    assert.equal(n.length, 1);
    assert.ok(n[0].body.includes(REASON));
  });

  it('menonaktifkan Pengurus/Petugas aktif terakhir ditolak 400; diizinkan bila ada penggantinya', async () => {
    const k = await approved(KEC_A);
    const onlyPengurus = await staff(k.id, 'PENGURUS');
    await assert.rejects(
      ctlU.updateStatus(onlyPengurus.user, { status: 'INACTIVE', reason: REASON } as never, adminA),
      (e: unknown) => e instanceof BadRequestException && /Pengurus terakhir/.test((e as Error).message)
    );
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: onlyPengurus.user } })).status, 'ACTIVE');
    // Petugas terakhir tetapi ada Pengurus aktif: diizinkan (Pengurus dihitung pencatat).
    const petugas = await staff(k.id, 'PETUGAS');
    await ctlU.updateStatus(petugas.user, { status: 'INACTIVE', reason: REASON } as never, adminA);
    // Pengurus kedua ada: pengurus pertama boleh dinonaktifkan, lalu yang terakhir ditolak.
    const second = await staff(k.id, 'PENGURUS');
    await ctlU.updateStatus(onlyPengurus.user, { status: 'SUSPENDED', reason: REASON } as never, adminA);
    await assert.rejects(
      async () => ctlU.updateStatus(second.user, { status: 'INACTIVE', reason: REASON } as never, adminA),
      BadRequestException
    );
    // Mengaktifkan kembali tidak dijaga.
    await ctlU.updateStatus(onlyPengurus.user, { status: 'ACTIVE', reason: REASON } as never, adminA);
  });

  it('DELETE users/:id: alasan wajib (dulu opsional); PATCH users/:id/membership: alasan wajib, audit, Pengurus tujuan diberi tahu', async () => {
    const k = await approved(KEC_A);
    const peng = await staff(k.id, 'PENGURUS');
    await staff(k.id, 'PENGURUS');
    const ang = await staff(k.id, 'ANGGOTA');
    await assert.rejects(async () => ctlU.remove(ang.user, {} as never, adminA), BadRequestException);
    const target = await staff(k.id, 'ANGGOTA');
    await assert.rejects(
      async () => ctlU.updateMembership(target.user, { komunitasId: kA3.id, role: 'ANGGOTA' } as never, adminA),
      BadRequestException
    );
    const k2 = await approved(KEC_A);
    const peng2 = await staff(k2.id, 'PENGURUS');
    await ctlU.updateMembership(target.user, { komunitasId: k2.id, role: 'ANGGOTA', reason: REASON } as never, adminA);
    const log = await prisma.auditLog.findFirst({ where: { entityId: target.user, action: 'ADMIN_USER_MEMBERSHIP_SET' } });
    assert.equal(diffOf(log).reason, REASON);
    assert.ok((await adminNotices(peng2.user)).length >= 1, 'Pengurus komunitas tujuan');
    assert.ok((await adminNotices(peng.user)).length >= 1, 'Pengurus komunitas asal');
    assert.deepEqual(await ctlU.remove(ang.user, { reason: REASON } as never, adminA), { deleted: true });
    const dLog = await prisma.auditLog.findFirst({ where: { entityId: ang.user, action: 'ADMIN_USER_DELETE' } });
    assert.deepEqual({ reason: diffOf(dLog).reason, byAdmin: diffOf(dLog).byAdmin }, { reason: REASON, byAdmin: true });
    assert.ok((await adminNotices(peng.user)).length >= 2, 'Pengurus diberi tahu penghapusan akun');
  });
});

describe('9. ekspor csv|xlsx|pdf', () => {
  const sig = (b: Buffer) => b.subarray(0, 4).toString('latin1');
  it('GET /komunitas/export: tiga format, header jumlah, audit; pagar wilayah; format salah 400', async () => {
    const mkRes = () => {
      const headers: Record<string, string> = {};
      let body: Buffer | null = null;
      return {
        headers,
        get body() {
          return body;
        },
        setHeader: (k: string, v: string) => (headers[k] = v),
        send: (b: Buffer) => (body = b)
      };
    };
    const expected = (await komunitasSvc.list({ adminActorId: adminA.id, pageSize: 100 })).total;
    for (const [fmt, magic] of [
      ['csv', 'Nama'],
      ['xlsx', 'PK\u0003\u0004'],
      ['pdf', '%PDF']
    ] as const) {
      const res = mkRes();
      await ctlK.exportList(adminA, res as never, { format: fmt, kecamatan: KEC_A });
      assert.equal(res.headers['X-Export-Count'], String(expected));
      assert.equal(res.headers['X-Export-Truncated'], 'false');
      // Bug PDF 13 Des: PDF tanpa Content-Disposition (memicu net::ERR_FAILED di Chromium); nama berkas di X-Export-Filename.
      if (fmt === 'pdf') assert.equal(res.headers['Content-Disposition'], undefined);
      else assert.match(res.headers['Content-Disposition'], new RegExp(`daftar-komunitas-.*\\.${fmt}`));
      assert.match(res.headers['X-Export-Filename'], new RegExp(`daftar-komunitas-.*\\.${fmt}`));
      const text = fmt === 'csv' ? res.body!.toString('utf8') : sig(res.body!);
      if (fmt === 'csv') {
        assert.ok(text.includes('Nama'));
        assert.ok(text.includes(kA.name));
        assert.ok(!text.includes(kB.name), 'wilayah lain tidak ikut');
      } else assert.equal(text, magic);
    }
    const res = mkRes();
    await assert.rejects(async () => ctlK.exportList(adminA, res as never, { format: 'doc' }), BadRequestException);
    const audit = await prisma.auditLog.findFirst({ where: { actorId: adminA.id, action: 'KOMUNITAS_EXPORTED' } });
    assert.ok(audit);
  });

  it('GET /users/export: JSON lama tanpa format; csv|xlsx|pdf dengan format; Admin Wilayah hanya wilayahnya', async () => {
    const mkRes = () => {
      const headers: Record<string, string> = {};
      let body: unknown = null;
      return {
        headers,
        get body() {
          return body;
        },
        setHeader: (k: string, v: string) => (headers[k] = v),
        send: (b: Buffer) => (body = b),
        json: (b: unknown) => (body = b)
      };
    };
    const legacy = mkRes();
    await ctlU.exportAll({ komunitasId: kA.id } as never, adminA, legacy as never);
    const lb = legacy.body as { success: boolean; data: { items: unknown[]; total: number } };
    assert.equal(lb.success, true);
    assert.ok(lb.data.total >= 3 && Array.isArray(lb.data.items));
    for (const fmt of ['csv', 'xlsx', 'pdf'] as const) {
      const res = mkRes();
      await ctlU.exportAll({ komunitasId: kA.id } as never, adminA, res as never, fmt);
      assert.equal(res.headers['X-Export-Count'], String(lb.data.total));
      assert.equal(res.headers['X-Export-Truncated'], 'false');
      const buf = res.body as Buffer;
      assert.equal(sig(buf), fmt === 'csv' ? 'ï»¿N' : fmt === 'xlsx' ? 'PK\u0003\u0004' : '%PDF');
    }
    await assert.rejects(async () => ctlU.exportAll({ komunitasId: kB.id } as never, adminA, mkRes() as never, 'csv'), ForbiddenException);
    await assert.rejects(async () => ctlU.exportAll({} as never, adminA, mkRes() as never, 'doc'), BadRequestException);
  });
});

describe('10. aksi massal', () => {
  it('POST /users/bulk-status: kontrak {total,berhasil,dilewati,hasil}; admin, diri sendiri, tak ada, status sama dilewati; alasan wajib', async () => {
    const k = await approved(KEC_A);
    await staff(k.id, 'PENGURUS');
    const a = await staff(k.id, 'ANGGOTA');
    const b = await staff(k.id, 'ANGGOTA');
    const adminTarget = await admin('REGIONAL_ADMIN', KEC_A);
    await prisma.komunitasMembership.create({
      data: { userId: adminTarget.id, komunitasId: k.id, role: 'ANGGOTA', memberCode: `UJI-${randomUUID().slice(0, 8)}` }
    });
    const outsider = await staff(kB.id, 'ANGGOTA');
    const dto = (reason?: string) =>
      ({ userIds: [a.user, b.user, adminTarget.id, adminA.id, 'tidak-ada', outsider.user], status: 'INACTIVE', reason }) as never;
    await assert.rejects(async () => ctlU.bulkStatus(dto(), adminA), BadRequestException);
    const r = await ctlU.bulkStatus(dto(REASON), adminA);
    assert.equal(r.total, 6);
    assert.equal(r.berhasil, 2);
    assert.equal(r.dilewati, 4);
    assert.equal(r.hasil.length, 6);
    const by = new Map(r.hasil.map((h) => [h.id, h]));
    assert.equal(by.get(a.user)!.status, 'BERHASIL');
    assert.equal(by.get(adminTarget.id)!.status, 'DILEWATI');
    assert.match(by.get(adminTarget.id)!.alasan!, /admin/i);
    assert.match(by.get(adminA.id)!.alasan!, /sendiri/i);
    assert.equal(by.get('tidak-ada')!.status, 'DILEWATI');
    assert.equal(by.get(outsider.user)!.status, 'DILEWATI', 'di luar wilayah');
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: a.user } })).status, 'INACTIVE');
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: adminTarget.id } })).status, 'ACTIVE');
    // Diulang: status sudah sama dilewati.
    const again = await ctlU.bulkStatus({ userIds: [a.user], status: 'INACTIVE', reason: REASON } as never, adminA);
    assert.deepEqual({ berhasil: again.berhasil, dilewati: again.dilewati }, { berhasil: 0, dilewati: 1 });
  });

  it('POST /komunitas/bulk-suspend & bulk-unsuspend: alasan wajib; di luar wilayah/belum disetujui/sudah disuspend dilewati', async () => {
    const x = await approved(KEC_A);
    const y = await approved(KEC_A);
    await staff(x.id, 'PENGURUS');
    const pending = await makeKomunitas(prisma);
    await prisma.komunitas.update({ where: { id: pending.id }, data: { kecamatan: KEC_A, verificationStatus: 'PENDING' } });
    track.komunitas.push(pending.id);
    const ids = [x.id, y.id, kB.id, pending.id, 'tidak-ada', kA4.id];
    await assert.rejects(async () => ctlK.bulkSuspend({ komunitasIds: ids } as never, adminA), BadRequestException);
    const r = await ctlK.bulkSuspend({ komunitasIds: ids, reason: REASON } as never, adminA);
    assert.equal(r.total, 6);
    assert.equal(r.berhasil, 2);
    assert.equal(r.dilewati, 4);
    const by = new Map(r.hasil.map((h) => [h.id, h]));
    assert.equal(by.get(kB.id)!.status, 'DILEWATI');
    assert.equal(by.get(pending.id)!.status, 'DILEWATI');
    assert.equal(by.get(kA4.id)!.status, 'DILEWATI', 'sudah disuspend');
    assert.ok((await prisma.komunitas.findUniqueOrThrow({ where: { id: x.id } })).suspendedAt);
    assert.equal(diffOf(await lastAudit(x.id, 'KOMUNITAS_SUSPEND')).reason, REASON);
    await assert.rejects(async () => ctlK.bulkUnsuspend({ komunitasIds: [x.id] } as never, adminA), BadRequestException);
    const u = await ctlK.bulkUnsuspend({ komunitasIds: [x.id, y.id, kB.id], reason: 'Pemeriksaan selesai' } as never, adminA);
    assert.deepEqual({ total: u.total, berhasil: u.berhasil, dilewati: u.dilewati }, { total: 3, berhasil: 2, dilewati: 1 });
    assert.equal((await prisma.komunitas.findUniqueOrThrow({ where: { id: x.id } })).suspendedAt, null);
    await assert.rejects(async () => ctlK.bulkSuspend({ komunitasIds: ids, reason: REASON } as never, adminNoScope), ForbiddenException);
    await assert.rejects(
      async () => ctlU.bulkStatus({ userIds: ['x'], status: 'INACTIVE', reason: REASON } as never, adminNoScope),
      ForbiddenException
    );
  });
});
