/**
 * Tes Catat hasil olahan (modul processing). Berjalan di rumahpilah_test; butuh migrasi 20261209100000_add_processing_records.
 * Jalankan lewat pembungkus uji: DATABASE_URL=<db uji> pnpm run test:olahan
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { KomunitasRoleGuard } from '../common/guards/komunitas-role.guard';
import type { PrismaService } from '../prisma/prisma.service';
import { authUser, cleanupFixtures, createTestPrisma, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { CreateProcessingRecordDto } from './dto/create-processing-record.dto';
import { ProcessingController } from './processing.controller';
import { ProcessingService, wibDateKey } from './processing.service';

let prisma: PrismaService;
let service: ProcessingService;
let guard: KomunitasRoleGuard;
const komunitasIds: string[] = [];

async function actor(komunitasId: string, role: 'PENGURUS' | 'PETUGAS' | 'ANGGOTA') {
  const user = await makeUser(prisma);
  const m = await makeMembership(prisma, user.id, komunitasId, role);
  return { user, m, auth: authUser(user.id, [{ membershipId: m.id, komunitasId, role }]) };
}

async function world() {
  const k = await makeKomunitas(prisma, 12);
  komunitasIds.push(k.id);
  return {
    k,
    pengurus: await actor(k.id, 'PENGURUS'),
    petugas: await actor(k.id, 'PETUGAS'),
    anggota: await actor(k.id, 'ANGGOTA')
  };
}

const today = () => wibDateKey(new Date());
function daysAgo(n: number): string {
  return new Date(Date.parse(`${today()}T00:00:00Z`) - n * 86400000).toISOString().slice(0, 10);
}

/** Memanggil guard untuk satu handler controller: true bila lolos, melempar ForbiddenException bila ditolak. */
async function guardPass(handler: keyof ProcessingController, user: unknown, komunitasId: string): Promise<boolean> {
  const ctx = {
    getHandler: () => ProcessingController.prototype[handler],
    getClass: () => ProcessingController,
    switchToHttp: () => ({ getRequest: () => ({ user, params: { komunitasId }, body: {} }) })
  } as unknown as ExecutionContext;
  return Promise.resolve().then(() => guard.canActivate(ctx));
}

describe('Catat hasil olahan', () => {
  before(async () => {
    prisma = await createTestPrisma();
    service = new ProcessingService(prisma);
    guard = new KomunitasRoleGuard(new Reflector(), prisma);
  });
  after(async () => {
    if (komunitasIds.length > 0) {
      await prisma.auditLog.deleteMany({ where: { komunitasId: { in: komunitasIds } } });
      await prisma.processingRecord.deleteMany({ where: { komunitasId: { in: komunitasIds } } });
      await prisma.processingType.deleteMany({ where: { komunitasId: { in: komunitasIds } } });
    }
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  it('petugas_buat_catatan_berhasil_dengan_pencatat', async () => {
    const w = await world();
    const type = await service.createType(w.k.id, { name: 'Maggot' }, w.pengurus.auth);
    const rec = await service.createRecord(
      w.k.id,
      { typeId: type.id, quantityKg: 12.5, recordedOn: today(), note: ' catatan ' },
      w.petugas.auth
    );
    assert.equal(rec.quantityKg, 12.5);
    assert.equal(rec.typeName, 'Maggot');
    assert.equal(rec.note, 'catatan');
    assert.equal(rec.recordedOn, today());
    assert.equal(rec.createdBy.membershipId, w.petugas.m.id);
    assert.equal(rec.createdBy.memberCode, w.petugas.m.memberCode);
    const row = await prisma.processingRecord.findUniqueOrThrow({ where: { id: rec.id } });
    assert.equal(row.createdById, w.petugas.user.id);
    assert.equal(row.recordedByMembershipId, w.petugas.m.id);
  });

  it('anggota_ditolak_403_di_semua_rute_dan_service', async () => {
    const w = await world();
    const type = await service.createType(w.k.id, { name: 'Kompos' }, w.pengurus.auth);
    for (const h of ['listTypes', 'createType', 'updateType', 'createRecord', 'summary', 'listRecords', 'removeRecord'] as const) {
      await assert.rejects(guardPass(h, w.anggota.auth, w.k.id), ForbiddenException, h);
    }
    await assert.rejects(
      service.createRecord(w.k.id, { typeId: type.id, quantityKg: 1, recordedOn: today() }, w.anggota.auth),
      ForbiddenException
    );
    assert.equal(await prisma.processingRecord.count({ where: { komunitasId: w.k.id } }), 0);
  });

  it('petugas_tidak_bisa_post_patch_jenis_dan_hapus_catatan_tetapi_bisa_baca_dan_catat', async () => {
    const w = await world();
    for (const h of ['createType', 'updateType', 'removeRecord'] as const) {
      await assert.rejects(guardPass(h, w.petugas.auth, w.k.id), ForbiddenException, h);
      assert.equal(await guardPass(h, w.pengurus.auth, w.k.id), true, h);
    }
    for (const h of ['listTypes', 'createRecord', 'summary', 'listRecords'] as const) {
      assert.equal(await guardPass(h, w.petugas.auth, w.k.id), true, h);
      assert.equal(await guardPass(h, w.pengurus.auth, w.k.id), true, h);
    }
    assert.equal(await guardPass('createType', authUser('admin', [], 'SUPER_ADMIN'), w.k.id), true);
  });

  it('petugas_komunitas_lain_ditolak_403', async () => {
    const w = await world();
    const other = await world();
    for (const h of ['listTypes', 'createRecord', 'summary', 'listRecords'] as const) {
      await assert.rejects(guardPass(h, other.petugas.auth, w.k.id), ForbiddenException, h);
    }
    const type = await service.createType(w.k.id, { name: 'Pupuk' }, w.pengurus.auth);
    // Service juga menolak pemanggil yang bukan staf di komunitas target.
    await assert.rejects(
      service.createRecord(w.k.id, { typeId: type.id, quantityKg: 1, recordedOn: today() }, other.petugas.auth),
      ForbiddenException
    );
  });

  it('nama_jenis_ganda_409_tanpa_beda_huruf_dan_spasi', async () => {
    const w = await world();
    const other = await world();
    await service.createType(w.k.id, { name: 'Maggot' }, w.pengurus.auth);
    for (const dup of ['maggot', '  MAGGOT  ', 'Maggot']) {
      await assert.rejects(service.createType(w.k.id, { name: dup }, w.pengurus.auth), (e: unknown) => {
        assert.ok(e instanceof ConflictException);
        assert.equal((e as ConflictException).message, 'Jenis ini sudah ada');
        return true;
      });
    }
    // Komunitas lain boleh memakai nama yang sama.
    await service.createType(other.k.id, { name: 'Maggot' }, other.pengurus.auth);
    // Ganti nama ke nama yang sudah ada juga 409; ganti ke diri sendiri (beda huruf) boleh.
    const b = await service.createType(w.k.id, { name: 'Kompos' }, w.pengurus.auth);
    await assert.rejects(service.updateType(w.k.id, b.id, { name: 'maggot' }, w.pengurus.auth), ConflictException);
    assert.equal((await service.updateType(w.k.id, b.id, { name: 'KOMPOS' }, w.pengurus.auth)).name, 'KOMPOS');
  });

  it('patch_jenis_milik_komunitas_itu_dan_audit_tertulis', async () => {
    const w = await world();
    const other = await world();
    const t = await service.createType(w.k.id, { name: 'Pupuk cair' }, w.pengurus.auth);
    await assert.rejects(service.updateType(other.k.id, t.id, { active: false }, other.pengurus.auth), NotFoundException);
    const off = await service.updateType(w.k.id, t.id, { active: false }, w.pengurus.auth);
    assert.equal(off.active, false);
    const logs = await prisma.auditLog.findMany({ where: { entityType: 'ProcessingType', entityId: t.id }, orderBy: { createdAt: 'asc' } });
    assert.deepEqual(
      logs.map((l) => l.action),
      ['PROCESSING_TYPE_CREATED', 'PROCESSING_TYPE_UPDATED']
    );
    assert.equal(logs[0].komunitasId, w.k.id);
    assert.equal(logs[1].actorId, w.pengurus.user.id);
    // Tanpa perubahan nyata tidak menulis log baru.
    await service.updateType(w.k.id, t.id, { active: false }, w.pengurus.auth);
    assert.equal(await prisma.auditLog.count({ where: { entityType: 'ProcessingType', entityId: t.id } }), 2);
  });

  it('daftar_jenis_urut_nama_dan_filter_active', async () => {
    const w = await world();
    const b = await service.createType(w.k.id, { name: 'Bokashi' }, w.pengurus.auth);
    await service.createType(w.k.id, { name: 'Arang' }, w.pengurus.auth);
    await service.updateType(w.k.id, b.id, { active: false }, w.pengurus.auth);
    const all = await service.listTypes(w.k.id, {});
    assert.deepEqual(
      all.map((t) => t.name),
      ['Arang', 'Bokashi']
    );
    assert.deepEqual(Object.keys(all[0]).sort(), ['active', 'id', 'name', 'unit']);
    assert.equal(all[0].unit, 'KG');
    assert.deepEqual(
      (await service.listTypes(w.k.id, { active: true })).map((t) => t.name),
      ['Arang']
    );
  });

  it('jenis_nonaktif_dan_jenis_komunitas_lain_ditolak', async () => {
    const w = await world();
    const other = await world();
    const t = await service.createType(w.k.id, { name: 'Lama' }, w.pengurus.auth);
    const foreign = await service.createType(other.k.id, { name: 'Asing' }, other.pengurus.auth);
    await service.updateType(w.k.id, t.id, { active: false }, w.pengurus.auth);
    await assert.rejects(
      service.createRecord(w.k.id, { typeId: t.id, quantityKg: 1, recordedOn: today() }, w.petugas.auth),
      BadRequestException
    );
    await assert.rejects(
      service.createRecord(w.k.id, { typeId: foreign.id, quantityKg: 1, recordedOn: today() }, w.petugas.auth),
      BadRequestException
    );
    await assert.rejects(
      service.createRecord(w.k.id, { typeId: 'tidak-ada', quantityKg: 1, recordedOn: today() }, w.petugas.auth),
      BadRequestException
    );
    assert.equal(await prisma.processingRecord.count({ where: { komunitasId: w.k.id } }), 0);
  });

  it('jumlah_nol_negatif_dan_lebih_dari_2_desimal_ditolak', async () => {
    const w = await world();
    const t = await service.createType(w.k.id, { name: 'Maggot' }, w.pengurus.auth);
    const dtoErrors = async (quantityKg: unknown) =>
      validate(plainToInstance(CreateProcessingRecordDto, { typeId: t.id, quantityKg, recordedOn: today() }));
    for (const bad of [0, -1, 1.005, 0.001, '5', null]) {
      assert.ok((await dtoErrors(bad)).length > 0, `DTO harus menolak ${String(bad)}`);
    }
    for (const ok of [0.01, 1, 12.5, 12.55, 100000]) {
      assert.equal((await dtoErrors(ok)).length, 0, `DTO harus menerima ${ok}`);
    }
    // Service menegakkan hal yang sama bila dipanggil tanpa pipa validasi.
    for (const bad of [0, -2, 1.005]) {
      await assert.rejects(
        service.createRecord(w.k.id, { typeId: t.id, quantityKg: bad, recordedOn: today() }, w.petugas.auth),
        BadRequestException
      );
    }
    assert.equal(await prisma.processingRecord.count({ where: { komunitasId: w.k.id } }), 0);
  });

  it('tanggal_produksi_tidak_masa_depan_dan_maks_mundur_1_tahun', async () => {
    const w = await world();
    const t = await service.createType(w.k.id, { name: 'Maggot' }, w.pengurus.auth);
    const make = (recordedOn: string) => service.createRecord(w.k.id, { typeId: t.id, quantityKg: 1, recordedOn }, w.petugas.auth);
    await assert.rejects(make(daysAgo(-1)), /masa depan/);
    await assert.rejects(make(daysAgo(400)), /1 tahun/);
    await assert.rejects(make('2026-02-30'), BadRequestException);
    await assert.rejects(make('bukan-tanggal'), BadRequestException);
    await make(today());
    await make(daysAgo(300));
    assert.equal(await prisma.processingRecord.count({ where: { komunitasId: w.k.id } }), 2);
  });

  it('petugas_hanya_melihat_miliknya_pengurus_melihat_semua_dengan_nama_dan_kode', async () => {
    const w = await world();
    const petugas2 = await actor(w.k.id, 'PETUGAS');
    const t = await service.createType(w.k.id, { name: 'Maggot' }, w.pengurus.auth);
    const t2 = await service.createType(w.k.id, { name: 'Kompos' }, w.pengurus.auth);
    const a = await service.createRecord(w.k.id, { typeId: t.id, quantityKg: 3, recordedOn: today() }, w.petugas.auth);
    await service.createRecord(w.k.id, { typeId: t.id, quantityKg: 4, recordedOn: daysAgo(2) }, petugas2.auth);
    await service.createRecord(w.k.id, { typeId: t2.id, quantityKg: 5, recordedOn: daysAgo(3) }, w.pengurus.auth);

    const mine = await service.listRecords(w.k.id, {}, w.petugas.auth);
    assert.equal(mine.total, 1);
    assert.deepEqual(
      mine.items.map((i) => i.id),
      [a.id]
    );
    assert.equal(mine.items[0].createdBy.name, w.petugas.user.name);
    assert.equal(mine.items[0].createdBy.memberCode, w.petugas.m.memberCode);

    const all = await service.listRecords(w.k.id, {}, w.pengurus.auth);
    assert.equal(all.total, 3);
    assert.deepEqual(
      all.items.map((i) => i.quantityKg),
      [3, 4, 5],
      'urut tanggal produksi terbaru dulu'
    );
    assert.equal(all.page, 1);

    assert.equal((await service.listRecords(w.k.id, { typeId: t2.id }, w.pengurus.auth)).total, 1);
    assert.equal((await service.listRecords(w.k.id, { from: daysAgo(2), to: today() }, w.pengurus.auth)).total, 2);
    assert.equal((await service.listRecords(w.k.id, { pageSize: 2, page: 2 }, w.pengurus.auth)).items.length, 1);
    await assert.rejects(service.listRecords(w.k.id, { from: today(), to: daysAgo(5) }, w.pengurus.auth), BadRequestException);
  });

  it('summary_jumlah_jenis_aktif_total_dan_per_jenis_benar_tanpa_catatan_terhapus', async () => {
    const w = await world();
    const a = await service.createType(w.k.id, { name: 'Arang' }, w.pengurus.auth);
    const b = await service.createType(w.k.id, { name: 'Bokashi' }, w.pengurus.auth);
    const c = await service.createType(w.k.id, { name: 'Cuka kayu' }, w.pengurus.auth);
    await service.createRecord(w.k.id, { typeId: a.id, quantityKg: 10.25, recordedOn: today() }, w.petugas.auth);
    await service.createRecord(w.k.id, { typeId: a.id, quantityKg: 4.5, recordedOn: today() }, w.pengurus.auth);
    const gone = await service.createRecord(w.k.id, { typeId: b.id, quantityKg: 99, recordedOn: today() }, w.petugas.auth);
    await service.removeRecord(w.k.id, gone.id, w.pengurus.auth, 'Salah catat jenis olahan');
    await service.updateType(w.k.id, c.id, { active: false }, w.pengurus.auth);

    const s = await service.summary(w.k.id, {});
    assert.equal(s.month, today().slice(0, 7));
    assert.equal(s.activeTypeCount, 2);
    assert.equal(s.totalKg, 14.75);
    assert.deepEqual(s.perType, [
      { typeId: a.id, name: 'Arang', totalKg: 14.75, count: 2 },
      { typeId: b.id, name: 'Bokashi', totalKg: 0, count: 0 }
    ]);
    const empty = await service.summary(w.k.id, { month: '2020-01' });
    assert.equal(empty.totalKg, 0);
    assert.equal(empty.activeTypeCount, 2);
    await assert.rejects(service.summary(w.k.id, { month: '2026-13' }), BadRequestException);
  });

  it('hapus_catatan_soft_delete_audit_dan_hilang_dari_daftar', async () => {
    const w = await world();
    const other = await world();
    const t = await service.createType(w.k.id, { name: 'Maggot' }, w.pengurus.auth);
    const rec = await service.createRecord(w.k.id, { typeId: t.id, quantityKg: 7, recordedOn: today() }, w.petugas.auth);
    await assert.rejects(service.removeRecord(other.k.id, rec.id, other.pengurus.auth, 'Alasan uji lengkap'), NotFoundException);
    await assert.rejects(service.removeRecord(w.k.id, rec.id, w.pengurus.auth), BadRequestException, 'alasan wajib');
    assert.deepEqual(await service.removeRecord(w.k.id, rec.id, w.pengurus.auth, 'Salah catat, dobel'), { id: rec.id, deleted: true });
    const row = await prisma.processingRecord.findUniqueOrThrow({ where: { id: rec.id } });
    assert.ok(row.deletedAt, 'baris tetap ada, hanya ditandai terhapus');
    const logs = await prisma.auditLog.findMany({ where: { entityType: 'ProcessingRecord', entityId: rec.id } });
    assert.equal(logs.length, 1);
    assert.equal(logs[0].action, 'PROCESSING_RECORD_DELETED');
    assert.equal(logs[0].actorId, w.pengurus.user.id);
    assert.equal(logs[0].komunitasId, w.k.id);
    assert.equal((await service.listRecords(w.k.id, {}, w.pengurus.auth)).total, 0);
    await assert.rejects(service.removeRecord(w.k.id, rec.id, w.pengurus.auth, 'Salah catat, dobel'), NotFoundException);
  });

  it('clientRequestId_idempoten_satu_baris_per_komunitas', async () => {
    const w = await world();
    const t = await service.createType(w.k.id, { name: 'Maggot' }, w.pengurus.auth);
    const key = `uji-${randomUUID()}`;
    const body = { typeId: t.id, quantityKg: 2, recordedOn: today(), clientRequestId: key };
    const hasil = await Promise.all([1, 2, 3].map(() => service.createRecord(w.k.id, body, w.petugas.auth)));
    assert.equal(new Set(hasil.map((h) => h.id)).size, 1);
    assert.equal(await prisma.processingRecord.count({ where: { komunitasId: w.k.id, clientRequestId: key } }), 1);
    const again = await service.createRecord(w.k.id, body, w.petugas.auth);
    assert.equal(again.id, hasil[0].id);
  });
});
