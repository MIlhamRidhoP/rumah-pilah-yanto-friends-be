/**
 * Jejak audit Admin (GET /audit-logs, /actions, /:id, /export). Super Admin (peran atau email SUPER_ADMIN_EMAIL) membaca semua;
 * Admin Wilayah hanya entri berkomunitas sewilayah (entri NULL tidak terlihat); REGIONAL_ADMIN tanpa wilayah dan pengguna biasa 403.
 * Berjalan di rumahpilah_test.
 * Jalankan lewat pembungkus: pnpm test:audit. Data uji memakai entityType acak lalu dibersihkan.
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ForbiddenException, NotFoundException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { SUPER_ADMIN_EMAIL } from '@green-community/types';
import { RolesGuard } from '../common/guards/roles.guard';
import type { PrismaService } from '../prisma/prisma.service';
import { authUser, cleanupFixtures, createTestPrisma, makeUser } from '../savings/test-support';
import { AuditLogController, KomunitasAuditLogController } from './audit-log.controller';
import { AUDIT_REDACTED, AuditLogService, redactDiff } from './audit-log.service';
import { QueryAuditLogsDto } from './dto/query-audit-logs.dto';
import { QueryKomunitasAuditLogsDto } from './dto/query-komunitas-audit-logs.dto';
import { KomunitasRoleGuard } from '../common/guards/komunitas-role.guard';

let prisma: PrismaService;
let service: AuditLogService;
const sfx = randomUUID().slice(0, 8);
const TYPE = `UjiAudit${sfx}`;
const OTHER_TYPE = `UjiAuditB${sfx}`;
const K_TYPE = `UjiAuditK${sfx}`;
const ACT_A = `UJI_A_${sfx}`;
const ACT_B = `UJI_B_${sfx}`;
const ACT_F = `UJI_F_${sfx}`;

let pelaku: { id: string; name: string; email: string };
let superRole: { id: string };
let superEmail: { id: string };
let scoped: { id: string };
let noScope: { id: string };
let biasa: { id: string };
let auths: Record<'superRole' | 'superEmail' | 'scoped' | 'noScope' | 'biasa', ReturnType<typeof authUser>>;
const logIds: Record<string, string> = {};
const exportActors: string[] = [];
let kIn: { id: string; name: string };
let kOut: { id: string; name: string };

const q = (o: Record<string, unknown> = {}) => plainToInstance(QueryAuditLogsDto, { entityType: TYPE, ...o });

async function admin(role: 'SUPER_ADMIN' | 'REGIONAL_ADMIN', regionScope?: string) {
  const u = await makeUser(prisma);
  await prisma.globalRoleAssignment.create({ data: { userId: u.id, role, regionScope: regionScope ?? null } });
  return u;
}

function ctx(user: unknown): ExecutionContext {
  return {
    getHandler: () => AuditLogController.prototype.list,
    getClass: () => AuditLogController,
    switchToHttp: () => ({ getRequest: () => ({ user }) })
  } as unknown as ExecutionContext;
}

before(async () => {
  prisma = await createTestPrisma();
  service = new AuditLogService(prisma);
  pelaku = await makeUser(prisma);
  const mkKom = (kec: string, tag: string) =>
    prisma.komunitas.create({
      data: { name: `UjiAuditK ${tag} ${sfx}`, slug: `uji-audit-${tag}-${sfx}`, kecamatan: kec, kelurahan: 'Uji', address: 'Alamat uji' }
    });
  kIn = await mkKom(`Wil-${sfx}`.toUpperCase(), 'in'); // huruf besar: pencocokan wilayah tidak membedakan huruf
  kOut = await mkKom(`Lain-${sfx}`, 'out');
  superRole = await admin('SUPER_ADMIN');
  scoped = await admin('REGIONAL_ADMIN', `Wil-${sfx}`);
  noScope = await admin('REGIONAL_ADMIN');
  biasa = await makeUser(prisma);
  const superEmailRow = await prisma.user.upsert({
    where: { email: SUPER_ADMIN_EMAIL },
    update: {},
    create: {
      email: SUPER_ADMIN_EMAIL,
      name: 'Admin Platform (uji)',
      passwordHash: 'x',
      // Seperti akun hasil seed: hanya REGIONAL_ADMIN (Super Admin lewat email), sehingga lolos assertStillGlobalAdmin.
      globalRoles: { create: { role: 'REGIONAL_ADMIN', regionScope: 'Antapani' } }
    },
    select: { id: true, globalRoles: { select: { role: true } } }
  });
  if (superEmailRow.globalRoles.length === 0) {
    await prisma.globalRoleAssignment.create({ data: { userId: superEmailRow.id, role: 'REGIONAL_ADMIN', regionScope: 'Antapani' } });
  }
  superEmail = { id: superEmailRow.id };
  auths = {
    superRole: authUser(superRole.id, [], 'SUPER_ADMIN'),
    superEmail: authUser(superEmail.id, [], 'REGIONAL_ADMIN'),
    scoped: authUser(scoped.id, [], 'REGIONAL_ADMIN'),
    noScope: authUser(noScope.id, [], 'REGIONAL_ADMIN'),
    biasa: authUser(biasa.id, [], null)
  };
  const mk = (
    key: string,
    data: {
      action: string;
      entityType?: string;
      entityId?: string;
      actorId?: string | null;
      diff?: unknown;
      createdAt?: Date;
      komunitasId?: string | null;
    }
  ) =>
    prisma.auditLog
      .create({
        data: {
          action: data.action,
          entityType: data.entityType ?? TYPE,
          entityId: data.entityId ?? `ent-${key}-${sfx}`,
          actorId: data.actorId === undefined ? pelaku.id : data.actorId,
          diff: (data.diff ?? {}) as never,
          createdAt: data.createdAt,
          komunitasId: data.komunitasId ?? null
        }
      })
      .then((r) => {
        logIds[key] = r.id;
      });
  await mk('a1', { action: ACT_A, createdAt: new Date('2026-01-01T10:00:00Z'), diff: { name: { from: 'a', to: 'b' } } });
  await mk('a2', { action: ACT_A, createdAt: new Date('2026-01-02T10:00:00Z') });
  await mk('b1', { action: ACT_B, createdAt: new Date('2026-01-03T10:00:00Z'), actorId: null });
  await mk('o1', { action: ACT_A, entityType: OTHER_TYPE, createdAt: new Date('2026-01-04T10:00:00Z') });
  await mk('rahasia', {
    action: ACT_A,
    createdAt: new Date('2026-01-05T10:00:00Z'),
    diff: { passwordHash: 'abc', nested: { refreshToken: 't', apiKey: 'k', ok: 1 }, list: [{ secret: 's', fine: 'y' }], from: 'x' }
  });
  await mk('kIn1', { action: ACT_A, entityType: K_TYPE, komunitasId: kIn.id, createdAt: new Date('2026-02-01T10:00:00Z') });
  await mk('kIn2', { action: ACT_B, entityType: K_TYPE, komunitasId: kIn.id, createdAt: new Date('2026-02-02T10:00:00Z') });
  await mk('kOut', { action: ACT_A, entityType: K_TYPE, komunitasId: kOut.id, createdAt: new Date('2026-02-03T10:00:00Z') });
  await mk('kNull', { action: ACT_A, entityType: K_TYPE, createdAt: new Date('2026-02-04T10:00:00Z') });
  await mk('formula', {
    action: ACT_F,
    createdAt: new Date('2026-01-06T10:00:00Z'),
    entityId: '=HYPERLINK("x")',
    diff: { note: 'x'.repeat(5000) }
  });
});

after(async () => {
  await prisma.auditLog.deleteMany({ where: { id: { in: Object.values(logIds) } } });
  await prisma.auditLog.deleteMany({ where: { action: 'AUDIT_LOGS_EXPORTED', actorId: { in: exportActors } } });
  await cleanupFixtures(prisma);
  await prisma.komunitas.deleteMany({ where: { id: { in: [kIn.id, kOut.id] } } });
  await prisma.$disconnect();
});

describe('1. Hak akses', () => {
  it('super_admin_peran_dan_email_lihat_daftar_detail_aksi_ekspor', async () => {
    for (const k of ['superRole', 'superEmail'] as const) {
      const u = auths[k];
      assert.equal((await service.list(q(), u)).total, 5);
      assert.equal((await service.findOne(logIds.a1, u)).id, logIds.a1);
      assert.ok((await service.actions(u)).items.includes(ACT_A));
      assert.equal((await service.exportCsv(q(), u)).count, 5);
      exportActors.push(u.id);
    }
  });

  it('regional_tanpa_scope_dan_pengguna_biasa_403_di_semua_rute', async () => {
    for (const k of ['noScope', 'biasa'] as const) {
      const u = auths[k];
      for (const call of [
        () => service.list(q(), u),
        () => service.actions(u),
        () => service.findOne(logIds.a1, u),
        () => service.exportCsv(q(), u)
      ]) {
        await assert.rejects(call(), (e: unknown) => e instanceof ForbiddenException);
      }
    }
  });

  it('guard_peran_menolak_pengguna_biasa_dan_meloloskan_admin_global', () => {
    const guard = new RolesGuard(new Reflector());
    assert.equal(guard.canActivate(ctx(auths.biasa)), false);
    assert.equal(guard.canActivate(ctx(auths.scoped)), true);
    assert.equal(guard.canActivate(ctx(auths.superRole)), true);
  });

  it('detail_tidak_ada_404', async () => {
    await assert.rejects(service.findOne(`tidak-ada-${sfx}`, auths.superRole), NotFoundException);
  });

  it('rute_statis_didaftarkan_sebelum_id', () => {
    const names = Object.getOwnPropertyNames(AuditLogController.prototype).filter((n) => n !== 'constructor');
    assert.ok(names.indexOf('actions') < names.indexOf('findOne'));
    assert.ok(names.indexOf('exportCsv') < names.indexOf('findOne'));
  });
});

describe('2. Filter dan paginasi', () => {
  const u = () => auths.superRole;

  it('urut_createdAt_menurun_dan_bentuk_respons', async () => {
    const r = await service.list(q(), u());
    assert.deepEqual(
      r.items.map((i) => i.id),
      [logIds.formula, logIds.rahasia, logIds.b1, logIds.a2, logIds.a1]
    );
    assert.equal(r.page, 1);
    assert.equal(r.pageSize, 25);
    const a1 = r.items.find((i) => i.id === logIds.a1)!;
    assert.deepEqual(a1.actor, { id: pelaku.id, name: pelaku.name, email: pelaku.email });
    assert.equal(r.items.find((i) => i.id === logIds.b1)!.actor, null);
  });

  it('filter_action_satu_banyak_koma_entityType_entityId_actorId', async () => {
    assert.equal((await service.list(q({ action: ACT_B }), u())).total, 1);
    assert.equal((await service.list(q({ action: [ACT_A, ACT_B] }), u())).total, 4);
    assert.equal((await service.list(q({ action: `${ACT_B},${ACT_F}` }), u())).total, 2);
    assert.equal((await service.list(q({ entityType: OTHER_TYPE }), u())).total, 1);
    assert.equal((await service.list(q({ entityId: `ent-a2-${sfx}` }), u())).total, 1);
    assert.equal((await service.list(q({ actorId: pelaku.id }), u())).total, 4);
  });

  it('filter_tanggal_dan_search_pelaku', async () => {
    assert.equal((await service.list(q({ dateFrom: '2026-01-02', dateTo: '2026-01-03' }), u())).total, 2);
    assert.equal((await service.list(q({ dateFrom: '2026-01-02T10:00:01Z' }), u())).total, 3);
    assert.equal((await service.list(q({ search: pelaku.email.toUpperCase() }), u())).total, 4);
    assert.equal((await service.list(q({ search: pelaku.name }), u())).total, 4);
    assert.equal((await service.list(q({ search: `tidak-ada-${sfx}` }), u())).total, 0);
  });

  it('paginasi_dan_batas_pageSize_100_di_DTO', async () => {
    const p1 = await service.list(q({ page: 1, pageSize: 2 }), u());
    const p3 = await service.list(q({ page: 3, pageSize: 2 }), u());
    assert.equal(p1.items.length, 2);
    assert.equal(p1.total, 5);
    assert.equal(p3.items.length, 1);
    assert.equal(p3.items[0].id, logIds.a1);
    assert.equal((await validate(plainToInstance(QueryAuditLogsDto, { pageSize: '101' }))).length, 1);
    assert.equal((await validate(plainToInstance(QueryAuditLogsDto, { pageSize: '100', action: 'A,B' }))).length, 0);
  });
});

describe('3. Redaksi', () => {
  it('redactDiff_menyembunyikan_kunci_sensitif_rekursif', () => {
    const r = redactDiff({
      passwordHash: 'a',
      x: { refreshToken: 'b', ok: 1 },
      l: [{ secret: 'c', y: 2 }],
      newPassword: 'd',
      from: 'ok'
    }) as {
      passwordHash: unknown;
      newPassword: unknown;
      from: unknown;
      x: { refreshToken: unknown; ok: unknown };
      l: { secret: unknown; y: unknown }[];
    };
    assert.equal(r.passwordHash, AUDIT_REDACTED);
    assert.equal(r.x.refreshToken, AUDIT_REDACTED);
    assert.equal(r.x.ok, 1);
    assert.equal(r.l[0].secret, AUDIT_REDACTED);
    assert.equal(r.l[0].y, 2);
    assert.equal(r.newPassword, AUDIT_REDACTED);
    assert.equal(r.from, 'ok');
    assert.equal(redactDiff(null), null);
  });

  it('daftar_detail_dan_ekspor_tidak_membocorkan_nilai_rahasia', async () => {
    const u = auths.superRole;
    const detail = JSON.stringify(await service.findOne(logIds.rahasia, u));
    const list = JSON.stringify((await service.list(q(), u)).items);
    const csv = (await service.exportCsv(q(), u)).csv;
    exportActors.push(u.id);
    for (const out of [detail, list, csv]) {
      assert.ok(!/abc/.test(out), 'nilai passwordHash bocor');
      assert.ok(!/"refreshToken":"t"|"apiKey":"k"|"secret":"s"/.test(out));
      assert.ok(out.includes('fine') && out.includes(AUDIT_REDACTED));
    }
    assert.ok(!csv.includes('abc'));
  });
});

describe('4. Ekspor CSV', () => {
  it('header_anti_formula_potong_diff_dan_audit_ekspor_tertulis', async () => {
    const u = auths.superRole;
    exportActors.push(u.id);
    const res = await service.exportCsv(q({ action: ACT_F, search: pelaku.email }), u, new Date('2026-02-03T00:00:00Z'));
    assert.equal(res.filename, 'jejak-audit-2026-02-03.csv');
    assert.equal(res.truncated, false);
    assert.equal(res.count, 1);
    const [header, row] = res.csv.replace(/^﻿/, '').split('\r\n');
    assert.equal(header, 'id,waktu,aksi,jenis_entitas,id_entitas,nama_pelaku,email_pelaku,ringkasan_diff');
    assert.ok(row.includes(`"'=HYPERLINK(""x"")"`), row);
    assert.ok(row.includes(pelaku.email));
    const diffCell = row.slice(row.indexOf('"{'));
    assert.ok(diffCell.length <= 2000 + 20);

    const log = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'AUDIT_LOGS_EXPORTED', actorId: u.id },
      orderBy: { createdAt: 'desc' }
    });
    const diff = log.diff as Record<string, unknown>;
    assert.equal(diff.count, 1);
    assert.equal(diff.truncated, false);
    assert.equal(diff.hasSearch, true);
    assert.deepEqual(diff.action, [ACT_F]);
    assert.ok(!JSON.stringify(diff).includes(pelaku.email));
    assert.equal(log.entityType, 'AuditLog');
  });
});

describe('5. Admin Wilayah dan komunitasId', () => {
  const kq = (o: Record<string, unknown> = {}) => plainToInstance(QueryAuditLogsDto, { entityType: K_TYPE, ...o });

  it('super_admin_lihat_semua_termasuk_null_dan_item_memuat_komunitas', async () => {
    const r = await service.list(kq(), auths.superRole);
    assert.equal(r.total, 4);
    const item = r.items.find((i) => i.id === logIds.kIn1)!;
    assert.deepEqual(item.komunitas, { id: kIn.id, name: kIn.name });
    assert.equal(r.items.find((i) => i.id === logIds.kNull)!.komunitas, null);
    assert.equal((await service.list(kq({ komunitasId: kOut.id }), auths.superRole)).total, 1);
  });

  it('admin_wilayah_hanya_entri_sewilayah_null_dan_luar_wilayah_tersaring', async () => {
    const r = await service.list(kq(), auths.scoped);
    assert.deepEqual(r.items.map((i) => i.id).sort(), [logIds.kIn1, logIds.kIn2].sort());
    assert.equal(r.total, 2);
    assert.equal((await service.list(kq({ komunitasId: kIn.id }), auths.scoped)).total, 2);
    assert.equal((await service.list(kq({ komunitasId: kIn.id, action: ACT_B }), auths.scoped)).total, 1);
    // entri lain di luar K_TYPE yang NULL (mis. a1) tidak pernah terlihat
    assert.equal((await service.list(q(), auths.scoped)).total, 0);
  });

  it('admin_wilayah_filter_komunitas_luar_wilayah_403', async () => {
    await assert.rejects(service.list(kq({ komunitasId: kOut.id }), auths.scoped), ForbiddenException);
    await assert.rejects(service.exportCsv(kq({ komunitasId: kOut.id }), auths.scoped), ForbiddenException);
    await assert.rejects(service.list(kq({ komunitasId: `tidak-ada-${sfx}` }), auths.scoped), ForbiddenException);
  });

  it('admin_wilayah_detail_sewilayah_lolos_luar_wilayah_dan_null_403', async () => {
    assert.equal((await service.findOne(logIds.kIn1, auths.scoped)).id, logIds.kIn1);
    await assert.rejects(service.findOne(logIds.kOut, auths.scoped), ForbiddenException);
    await assert.rejects(service.findOne(logIds.kNull, auths.scoped), ForbiddenException);
  });

  it('admin_wilayah_aksi_dan_ekspor_mengikuti_wilayah', async () => {
    const acts = (await service.actions(auths.scoped)).items;
    assert.ok(acts.includes(ACT_A) && acts.includes(ACT_B));
    assert.ok(!acts.includes(ACT_F), 'aksi yang hanya ada di entri NULL tidak muncul');
    const res = await service.exportCsv(kq(), auths.scoped);
    exportActors.push(auths.scoped.id);
    assert.equal(res.count, 2);
    assert.ok(!res.csv.includes(`ent-kOut-${sfx}`) && !res.csv.includes(`ent-kNull-${sfx}`));
    assert.ok(res.csv.includes(`ent-kIn1-${sfx}`));
    const log = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'AUDIT_LOGS_EXPORTED', actorId: auths.scoped.id },
      orderBy: { createdAt: 'desc' }
    });
    assert.equal(log.komunitasId, null);
    await service.exportCsv(kq({ komunitasId: kIn.id }), auths.scoped);
    const log2 = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'AUDIT_LOGS_EXPORTED', actorId: auths.scoped.id },
      orderBy: { createdAt: 'desc' }
    });
    assert.equal(log2.komunitasId, kIn.id);
  });

  it('super_admin_ekspor_dengan_filter_komunitas', async () => {
    const res = await service.exportCsv(kq({ komunitasId: kOut.id }), auths.superRole);
    exportActors.push(auths.superRole.id);
    assert.equal(res.count, 1);
  });
});

describe('6. Jejak audit per komunitas (Pengurus)', () => {
  const kq = (o: Record<string, unknown> = {}) => plainToInstance(QueryKomunitasAuditLogsDto, { entityType: K_TYPE, ...o });
  let guard: KomunitasRoleGuard;
  let pengurusIn: ReturnType<typeof authUser>;
  let pengurusOut: ReturnType<typeof authUser>;
  let petugasIn: ReturnType<typeof authUser>;
  let anggotaIn: ReturnType<typeof authUser>;

  const gctx = (user: unknown, komunitasId: string): ExecutionContext =>
    ({
      getHandler: () => KomunitasAuditLogController.prototype.list,
      getClass: () => KomunitasAuditLogController,
      switchToHttp: () => ({ getRequest: () => ({ user, params: { komunitasId }, body: {} }) })
    }) as unknown as ExecutionContext;
  const can = async (u: unknown, kid: string) => {
    try {
      return await guard.canActivate(gctx(u, kid));
    } catch (e) {
      assert.ok(e instanceof ForbiddenException);
      return false;
    }
  };

  before(() => {
    guard = new KomunitasRoleGuard(new Reflector(), prisma);
    const m = (kid: string, role: 'PENGURUS' | 'PETUGAS' | 'ANGGOTA') => [{ membershipId: `m-${sfx}`, komunitasId: kid, role }];
    pengurusIn = authUser(pelaku.id, m(kIn.id, 'PENGURUS'));
    pengurusOut = authUser(pelaku.id, m(kOut.id, 'PENGURUS'));
    petugasIn = authUser(pelaku.id, m(kIn.id, 'PETUGAS'));
    anggotaIn = authUser(pelaku.id, m(kIn.id, 'ANGGOTA'));
  });

  it('guard_pengurus_sendiri_lolos_lainnya_403', async () => {
    assert.equal(await can(pengurusIn, kIn.id), true);
    assert.equal(await can(pengurusOut, kIn.id), false, 'pengurus komunitas lain');
    assert.equal(await can(petugasIn, kIn.id), false);
    assert.equal(await can(anggotaIn, kIn.id), false);
  });

  it('guard_admin_wilayah_sewilayah_lolos_luar_403_super_admin_lolos', async () => {
    assert.equal(await can(auths.scoped, kIn.id), true);
    assert.equal(await can(auths.scoped, kOut.id), false);
    assert.equal(await can(auths.noScope, kIn.id), false);
    assert.equal(await can(auths.superRole, kOut.id), true);
  });

  it('hanya_entri_komunitas_itu_null_dan_komunitas_lain_tidak_tampil', async () => {
    const r = await service.listForKomunitas(kIn.id, kq());
    assert.deepEqual(r.items.map((i) => i.id).sort(), [logIds.kIn1, logIds.kIn2].sort());
    assert.equal(r.total, 2);
    assert.deepEqual(
      r.items.map((i) => i.createdAt.getTime()),
      [...r.items.map((i) => i.createdAt.getTime())].sort((a, b) => b - a)
    );
    assert.deepEqual(r.items[0].komunitas, { id: kIn.id, name: kIn.name });
    assert.equal(r.page, 1);
    assert.equal(r.pageSize, 25);
    assert.equal((await service.listForKomunitas(kOut.id, kq())).total, 1);
    assert.equal((await service.listForKomunitas(kIn.id, plainToInstance(QueryKomunitasAuditLogsDto, { entityType: TYPE }))).total, 0);
  });

  it('email_pelaku_tidak_tampil_dan_search_hanya_nama', async () => {
    const r = await service.listForKomunitas(kIn.id, kq());
    for (const i of r.items) {
      assert.deepEqual(i.actor, { id: pelaku.id, name: pelaku.name });
      assert.ok(!('email' in (i.actor as object)));
    }
    assert.ok(!JSON.stringify(r).includes(pelaku.email));
    assert.equal((await service.listForKomunitas(kIn.id, kq({ search: pelaku.name }))).total, 2);
    assert.equal((await service.listForKomunitas(kIn.id, kq({ search: pelaku.email }))).total, 0, 'email tidak dicari');
  });

  it('filter_action_banyak_actorId_tanggal_dan_paginasi', async () => {
    assert.equal((await service.listForKomunitas(kIn.id, kq({ action: [ACT_A, ACT_B] }))).total, 2);
    assert.equal((await service.listForKomunitas(kIn.id, kq({ action: ACT_B }))).total, 1);
    assert.equal((await service.listForKomunitas(kIn.id, kq({ actorId: pelaku.id }))).total, 2);
    assert.equal((await service.listForKomunitas(kIn.id, kq({ entityId: `ent-kIn1-${sfx}` }))).total, 1);
    assert.equal((await service.listForKomunitas(kIn.id, kq({ dateFrom: '2026-02-02', dateTo: '2026-02-02' }))).total, 1);
    const p2 = await service.listForKomunitas(kIn.id, kq({ page: 2, pageSize: 1 }));
    assert.equal(p2.items.length, 1);
    assert.equal(p2.items[0].id, logIds.kIn1);
    assert.equal((await validate(plainToInstance(QueryKomunitasAuditLogsDto, { pageSize: '51' }))).length, 1);
    assert.equal((await validate(plainToInstance(QueryKomunitasAuditLogsDto, { pageSize: '50' }))).length, 0);
  });

  it('aksi_hanya_milik_komunitas_itu', async () => {
    const a = (await service.actionsForKomunitas(kIn.id)).items;
    assert.ok(a.includes(ACT_A) && a.includes(ACT_B));
    assert.ok(!a.includes(ACT_F));
    const o = (await service.actionsForKomunitas(kOut.id)).items;
    assert.ok(o.includes(ACT_A) && !o.includes(ACT_B));
  });

  it('redaksi_berlaku', async () => {
    const row = await prisma.auditLog.create({
      data: {
        action: ACT_A,
        entityType: K_TYPE,
        entityId: `ent-red-${sfx}`,
        actorId: pelaku.id,
        komunitasId: kIn.id,
        diff: { passwordHash: 'abc', nested: { refreshToken: 't', ok: 1 } } as never
      }
    });
    logIds.red = row.id;
    const r = await service.listForKomunitas(kIn.id, kq({ entityId: `ent-red-${sfx}` }));
    const out = JSON.stringify(r);
    assert.ok(!out.includes('abc') && !out.includes('"t"'));
    assert.ok(out.includes(AUDIT_REDACTED) && out.includes('"ok":1'));
  });
});
