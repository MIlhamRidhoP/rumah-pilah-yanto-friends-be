/**
 * Tambahan Admin (hanya baca / filter opsional): GET /users (regionScope, filter komunitasId), /users/export, /users/deleted (peran terakhir),
 * GET /komunitas/attention, /komunitas/stats-admin, filter suspended di GET /komunitas. Berjalan di rumahpilah_test (lewat pembungkus).
 * Kecamatan acak per jalan; data uji dibersihkan. Hitungan eksak diuji pada Admin Wilayah (wilayah unik); Super Admin memakai >=.
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ForbiddenException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthService } from '../auth/auth.service';
import { RolesGuard } from '../common/guards/roles.guard';
import type { PrismaService } from '../prisma/prisma.service';
import { authUser, cleanupFixtures, createTestPrisma, makeDeposit, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { UsersService } from '../users/users.service';
import { KomunitasController } from './komunitas.controller';
import { KomunitasService } from './komunitas.service';

let prisma: PrismaService;
let users: UsersService;
let komunitas: KomunitasService;
const sfx = randomUUID().slice(0, 8);
const KEC_A = `Tambah-A-${sfx}`;
const KEC_B = `Tambah-B-${sfx}`;
const HOUR = 60 * 60 * 1000;
const ago = (h: number) => new Date(Date.now() - h * HOUR);

type Ids = { id: string; name: string };
let kA1: Ids; // APPROVED, staf aktif, 1 setoran lama + 1 baru -> perlu perhatian
let kA2: Ids; // APPROVED, tanpa staf aktif
let kA3: Ids; // APPROVED, staf aktif, disuspend
let kA4: Ids; // APPROVED, staf aktif, setoran baru saja -> TIDAK perlu perhatian
let kA5: Ids; // PENDING tanpa staf -> TIDAK dihitung
let kA7: Ids; // APPROVED, dihapus -> tidak dihitung
let kB1: Ids;
let superId: string;
let regionA: string;
let regionB: string;
let noScope: string;
let biasa: ReturnType<typeof authUser>;
let uAnggotaA1: string;
let uPetugasA1: string;
let uB: string;

async function admin(role: 'SUPER_ADMIN' | 'REGIONAL_ADMIN', regionScope?: string) {
  const u = await makeUser(prisma);
  await prisma.globalRoleAssignment.create({ data: { userId: u.id, role, regionScope: regionScope ?? null } });
  return u.id;
}

async function setK(id: string, data: Record<string, unknown>) {
  await prisma.komunitas.update({ where: { id }, data });
}

before(async () => {
  prisma = await createTestPrisma();
  const auth = new AuthService(prisma, null as never, null as never, null as never, null as never);
  users = new UsersService(prisma, auth);
  komunitas = new KomunitasService(prisma, auth, null as never, null as never);

  const mk = async (kec: string, label: string, data: Record<string, unknown>): Promise<Ids> => {
    const k = await makeKomunitas(prisma);
    const name = `Tambah ${sfx} ${label}`;
    await setK(k.id, { kecamatan: kec, name, verificationStatus: 'APPROVED', ...data });
    return { id: k.id, name };
  };
  kA1 = await mk(KEC_A.toUpperCase(), 'A1', {});
  kA2 = await mk(KEC_A, 'A2', {});
  kA3 = await mk(KEC_A, 'A3', { suspendedAt: new Date() });
  kA4 = await mk(KEC_A, 'A4', {});
  kA5 = await mk(KEC_A, 'A5', { verificationStatus: 'PENDING' });
  await mk(KEC_A, 'A6', { verificationStatus: 'REJECTED' });
  kA7 = await mk(KEC_A, 'A7', { deletedAt: new Date() });
  kB1 = await mk(KEC_B, 'B1', {});

  // Staf aktif: A1, A3, A4, B1. A2 hanya punya ANGGOTA + PETUGAS INACTIVE. A5 tanpa staf.
  const staff = async (k: Ids, role: 'PETUGAS' | 'PENGURUS' = 'PENGURUS') => {
    const u = await makeUser(prisma);
    const m = await makeMembership(prisma, u.id, k.id, role);
    return { u, m };
  };
  const s1 = await staff(kA1, 'PETUGAS');
  uPetugasA1 = s1.u.id;
  await staff(kA3);
  const s4 = await staff(kA4);
  const sB = await staff(kB1);
  uB = sB.u.id;
  const ang1 = await makeUser(prisma);
  uAnggotaA1 = ang1.id;
  const angM = await makeMembership(prisma, ang1.id, kA1.id, 'ANGGOTA');
  const a2 = await makeUser(prisma);
  await makeMembership(prisma, a2.id, kA2.id, 'ANGGOTA');
  const a2p = await makeUser(prisma);
  const a2pm = await makeMembership(prisma, a2p.id, kA2.id, 'PETUGAS');
  await prisma.komunitasMembership.update({ where: { id: a2pm.id }, data: { status: 'INACTIVE' } });

  // Setoran SUBMITTED: A1 lama (60 jam) + baru (1 jam); A4 baru (1 jam) + lama tapi VERIFIED; A2 lama tapi sudah dihapus (deletedAt).
  const dep = async (
    k: Ids,
    m: { id: string },
    a: { id: string } | null,
    createdAt: Date,
    status: 'SUBMITTED' | 'VERIFIED' = 'SUBMITTED',
    deleted = false
  ) => {
    const d = await makeDeposit(prisma, { komunitasId: k.id, petugasMembershipId: m.id, anggotaMembershipId: a?.id ?? null, status });
    await prisma.wasteTransaction.update({ where: { id: d.id }, data: { createdAt, ...(deleted ? { deletedAt: new Date() } : {}) } });
  };
  await dep(kA1, s1.m, angM, ago(60));
  await dep(kA1, s1.m, angM, ago(1));
  await dep(kA4, s4.m, null, ago(1));
  await dep(kA4, s4.m, null, ago(100), 'VERIFIED');
  await dep(kA4, s4.m, null, ago(100), 'SUBMITTED', true);

  superId = await admin('SUPER_ADMIN');
  regionA = await admin('REGIONAL_ADMIN', KEC_A);
  regionB = await admin('REGIONAL_ADMIN', KEC_B);
  noScope = await admin('REGIONAL_ADMIN');
  biasa = authUser((await makeUser(prisma)).id, []);
});
after(async () => {
  await prisma.globalRoleAssignment.deleteMany({ where: { userId: { in: [superId, regionA, regionB, noScope] } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('GET /users: regionScope per peran global', () => {
  it('item admin menyertakan globalRoles dengan regionScope; field lama tetap', async () => {
    const r = await users.list({ roleFilter: 'ADMIN', search: undefined, pageSize: 100 }, superId);
    const a = r.items.find((i) => i.id === regionA);
    const s = r.items.find((i) => i.id === superId);
    assert.ok(a && s);
    assert.deepEqual(a.globalRoles, [{ role: 'REGIONAL_ADMIN', regionScope: KEC_A }]);
    assert.equal(a.regionScope, KEC_A);
    assert.equal(a.globalRole, 'REGIONAL_ADMIN');
    assert.deepEqual(s.globalRoles, [{ role: 'SUPER_ADMIN', regionScope: null }]);
    assert.equal(s.regionScope, null);
    for (const key of ['id', 'name', 'email', 'phone', 'status', 'globalRole', 'memberships', 'lastActiveAt', 'createdAt'])
      assert.ok(key in a, key);
  });

  it('pengguna biasa: globalRoles kosong, regionScope null', async () => {
    const r = await users.list({ komunitasId: kA1.id }, superId);
    const p = r.items.find((i) => i.id === uPetugasA1);
    assert.ok(p);
    assert.deepEqual(p.globalRoles, []);
    assert.equal(p.regionScope, null);
  });
});

describe('filter komunitasId di GET /users dan /users/export', () => {
  it('Super Admin: hanya pengguna berkeanggotaan di komunitas itu', async () => {
    const r = await users.list({ komunitasId: kA1.id, pageSize: 100 }, superId);
    assert.deepEqual(r.items.map((i) => i.id).sort(), [uAnggotaA1, uPetugasA1].sort());
    assert.equal(r.total, 2);
  });

  it('digabung roleFilter: peran dicari di komunitas yang sama', async () => {
    const r = await users.list({ komunitasId: kA1.id, roleFilter: 'PETUGAS' }, superId);
    assert.deepEqual(
      r.items.map((i) => i.id),
      [uPetugasA1]
    );
    const none = await users.list({ komunitasId: kA1.id, roleFilter: 'PENGURUS' }, superId);
    assert.equal(none.total, 0);
  });

  it('tanpa komunitasId perilaku lama (tidak terfilter)', async () => {
    const r = await users.list({ pageSize: 100 }, superId);
    assert.ok(r.total > 2);
  });

  it('komunitas tidak ada: kosong untuk Super Admin', async () => {
    const r = await users.list({ komunitasId: 'tidak-ada' }, superId);
    assert.equal(r.total, 0);
  });

  it('Admin Wilayah: komunitas sewilayah boleh, luar wilayah 403, tanpa regionScope 403', async () => {
    const ok = await users.list({ komunitasId: kA1.id }, regionA);
    assert.equal(ok.total, 2);
    await assert.rejects(() => users.list({ komunitasId: kB1.id }, regionA), ForbiddenException);
    await assert.rejects(() => users.list({ komunitasId: kA1.id }, regionB), ForbiddenException);
    await assert.rejects(() => users.list({ komunitasId: kA1.id }, noScope), ForbiddenException);
    await assert.rejects(() => users.list({ komunitasId: 'tidak-ada' }, regionA), ForbiddenException);
    const own = await users.list({ komunitasId: kB1.id }, regionB);
    assert.deepEqual(
      own.items.map((i) => i.id),
      [uB]
    );
  });

  it('ekspor: filter dan pagar yang sama', async () => {
    const r = await users.exportAll({ komunitasId: kA1.id }, superId);
    assert.deepEqual(r.items.map((i) => i.id).sort(), [uAnggotaA1, uPetugasA1].sort());
    await assert.rejects(() => users.exportAll({ komunitasId: kB1.id }, regionA), ForbiddenException);
  });
});

describe('GET /users/deleted: peran terakhir dan kode anggota', () => {
  it('menyertakan lastRole, lastKomunitasName, memberCode tanpa data sensitif', async () => {
    const u = await makeUser(prisma);
    const m = await makeMembership(prisma, u.id, kA1.id, 'PETUGAS');
    await prisma.komunitasMembership.update({ where: { id: m.id }, data: { status: 'INACTIVE' } });
    const u2 = await makeUser(prisma);
    await prisma.user.updateMany({ where: { id: { in: [u.id, u2.id] } }, data: { status: 'DELETED', deletedAt: new Date() } });
    const r = await users.listRecoverableDeleted(superId);
    const a = r.items.find((i) => i.id === u.id);
    const b = r.items.find((i) => i.id === u2.id);
    assert.ok(a && b);
    assert.equal(a.lastRole, 'PETUGAS');
    assert.equal(a.lastKomunitasName, kA1.name);
    assert.equal(a.memberCode, m.memberCode);
    assert.equal(b.lastRole, null);
    assert.equal(b.memberCode, null);
    assert.deepEqual(Object.keys(a).sort(), [
      'createdAt',
      'deletedAt',
      'email',
      'id',
      'lastKomunitasName',
      'lastRole',
      'memberCode',
      'name',
      'phone',
      'recoverableUntil'
    ]);
  });

  it('peran global yang masih tercatat menjadi lastRole', async () => {
    const u = await makeUser(prisma);
    await prisma.globalRoleAssignment.create({ data: { userId: u.id, role: 'REGIONAL_ADMIN', regionScope: KEC_A } });
    await prisma.user.update({ where: { id: u.id }, data: { status: 'DELETED', deletedAt: new Date() } });
    const r = await users.listRecoverableDeleted(superId);
    assert.equal(r.items.find((i) => i.id === u.id)?.lastRole, 'REGIONAL_ADMIN');
    await prisma.globalRoleAssignment.deleteMany({ where: { userId: u.id } });
  });

  it('Admin Wilayah tetap 403', async () => {
    await assert.rejects(() => users.listRecoverableDeleted(regionA), ForbiddenException);
  });
});

describe('GET /komunitas/attention', () => {
  it('Admin Wilayah A: hanya komunitas A yang memenuhi kriteria, dengan hitungan eksak', async () => {
    const r = await komunitas.attention(regionA);
    const byId = new Map(r.items.map((i) => [i.komunitasId, i]));
    assert.deepEqual([...byId.keys()].sort(), [kA1.id, kA2.id, kA3.id].sort());
    assert.equal(r.total, 3);
    assert.deepEqual(byId.get(kA1.id), {
      komunitasId: kA1.id,
      name: kA1.name,
      kecamatan: KEC_A.toUpperCase(),
      pendingCount: 2,
      pendingOlderThan48h: 1,
      noActiveStaff: false,
      suspended: false
    });
    assert.deepEqual(
      { s: byId.get(kA2.id)?.noActiveStaff, p: byId.get(kA2.id)?.pendingCount, x: byId.get(kA2.id)?.suspended },
      { s: true, p: 0, x: false }
    );
    assert.deepEqual({ s: byId.get(kA3.id)?.suspended, n: byId.get(kA3.id)?.noActiveStaff }, { s: true, n: false });
    assert.ok(!byId.has(kA4.id), 'setoran baru + staf aktif: tidak perlu perhatian');
    assert.ok(!byId.has(kA5.id), 'PENDING tidak dihitung');
    assert.ok(!byId.has(kA7.id), 'terhapus tidak dihitung');
    assert.ok(!byId.has(kB1.id), 'di luar wilayah');
  });

  it('Super Admin melihat lintas wilayah; B tanpa perhatian tidak muncul', async () => {
    const r = await komunitas.attention(superId);
    const ids = r.items.map((i) => i.komunitasId);
    for (const id of [kA1.id, kA2.id, kA3.id]) assert.ok(ids.includes(id));
    assert.ok(!ids.includes(kB1.id));
    const b = await komunitas.attention(regionB);
    assert.equal(b.total, 0);
  });

  it('REGIONAL_ADMIN tanpa regionScope 403', async () => {
    await assert.rejects(() => komunitas.attention(noScope), ForbiddenException);
  });
});

describe('GET /komunitas/stats-admin', () => {
  it('Admin Wilayah A: hitungan eksak, deleted null', async () => {
    const r = await komunitas.statsAdmin(regionA);
    // Hidup di A: A1,A2,A3,A4 (APPROVED), A5 (PENDING), A6 (REJECTED); A7 terhapus.
    assert.deepEqual(r, { total: 6, approved: 4, pending: 1, rejected: 1, suspended: 1, deleted: null });
  });

  it('PENDING + REVIEW digabung', async () => {
    await setK(kA5.id, { verificationStatus: 'REVIEW' });
    assert.equal((await komunitas.statsAdmin(regionA)).pending, 1);
    await setK(kA5.id, { verificationStatus: 'PENDING' });
  });

  it('Super Admin: deleted berupa angka dan total >= wilayah', async () => {
    const r = await komunitas.statsAdmin(superId);
    assert.ok(typeof r.deleted === 'number' && r.deleted >= 1);
    assert.ok(r.total >= 7 && r.approved >= 5 && r.suspended >= 1);
  });

  it('REGIONAL_ADMIN tanpa regionScope 403', async () => {
    await assert.rejects(() => komunitas.statsAdmin(noScope), ForbiddenException);
  });
});

describe('filter suspended di GET /komunitas (daftar admin)', () => {
  const q = (suspended?: string) => komunitas.list({ adminActorId: regionA, suspended, pageSize: 100 });

  it('bawaan tanpa filter: semua yang belum dihapus', async () => {
    const r = await q();
    assert.equal(r.total, 6);
  });

  it('suspended=true hanya yang disuspend; false hanya yang tidak', async () => {
    const t = await q('true');
    assert.deepEqual(
      t.items.map((i) => i.id),
      [kA3.id]
    );
    const f = await q('false');
    assert.equal(f.total, 5);
    assert.ok(!f.items.some((i) => i.id === kA3.id));
  });

  it('nilai lain diabaikan (bawaan)', async () => {
    assert.equal((await q('mungkin')).total, 6);
  });

  it('daftar publik tidak terpengaruh', async () => {
    const r = await komunitas.list({ publicOnly: true, suspended: 'true', kecamatan: KEC_A, pageSize: 100 });
    assert.ok(r.items.some((i) => i.id === kA2.id));
  });
});

describe('guard: hanya admin global', () => {
  const guard = new RolesGuard(new Reflector());
  const ctx = (handler: (...a: never[]) => unknown, user: unknown) =>
    ({
      getHandler: () => handler,
      getClass: () => KomunitasController,
      switchToHttp: () => ({ getRequest: () => ({ user }) })
    }) as unknown as ExecutionContext;

  for (const [nama, handler] of [
    ['attention', KomunitasController.prototype.attention],
    ['statsAdmin', KomunitasController.prototype.statsAdmin]
  ] as const) {
    it(`${nama}: non-admin ditolak, admin global lolos`, () => {
      assert.equal(guard.canActivate(ctx(handler as never, biasa)), false);
      assert.equal(guard.canActivate(ctx(handler as never, authUser('x', [], 'REGIONAL_ADMIN'))), true);
      assert.equal(guard.canActivate(ctx(handler as never, authUser('x', [], 'SUPER_ADMIN'))), true);
    });
  }
});
