/**
 * Regresi API 17 Des: (1) pencarian/filter teks tidak boleh 500 untuk `\`, `%`, `_` dan harus cocok LITERAL (bukan wildcard);
 * (2) jaring pengaman filter: galat Postgres kelas 22 dari Prisma menjadi 400; (3) ekspor/laporan yang menulis jejak audit memvalidasi
 * komunitasId SEBELUM menulis (404/403, bukan galat FK P2003); (4) pesan penolakan Pengurus terakhir menyebut Pengurus.
 * Berjalan di rumahpilah_test. Jalankan: pnpm test:regresi-api (lewat pembungkus uji).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { AuthUser } from '@green-community/types';
import type { AuthService } from '../auth/auth.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { KomunitasService } from '../komunitas/komunitas.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import type { PrismaService } from '../prisma/prisma.service';
import { ReportsExportService } from '../reports/reports-export.service';
import { ReportsService } from '../reports/reports.service';
import { RewardsService } from '../rewards/rewards.service';
import { authUser, cleanupFixtures, createTestPrisma, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { UsersService } from '../users/users.service';
import { WasteCatalogService } from '../waste-catalog/waste-catalog.service';
import { WasteTransactionsRingkasanService } from '../waste-transactions/waste-transactions-ringkasan.service';
import { emailInsensitive } from './email';
import { isGalatInputDatabase, kodePostgresKelas22 } from './filters/http-exception.filter';
import { escapeLike, ilikeContains, ilikeEquals } from './teks-like';

let prisma: PrismaService;
let komunitasService: KomunitasService;
let superAdmin: AuthUser;
let wilayahAdmin: AuthUser;
const roleAssignUsers: string[] = [];
const tag = () => Math.random().toString(36).slice(2, 8);
const NILAI = ['\\', 'a\\', '%', '_', '\\%', '100%', 'a_b'];
const ID_TAK_ADA = '00000000-0000-4000-8000-000000000000';

before(async () => {
  prisma = await createTestPrisma();
  const authStub = { assertStillGlobalAdmin: async () => undefined, invalidateSessions: async () => undefined } as unknown as AuthService;
  komunitasService = new KomunitasService(prisma, authStub, new NotificationsService(prisma), new WasteCatalogService(prisma));
  const a = await makeUser(prisma);
  await prisma.globalRoleAssignment.create({ data: { userId: a.id, role: 'SUPER_ADMIN', regionScope: null } });
  superAdmin = authUser(a.id, [], 'SUPER_ADMIN');
  const w = await makeUser(prisma);
  await prisma.globalRoleAssignment.create({ data: { userId: w.id, role: 'REGIONAL_ADMIN', regionScope: 'Wilayah Uji Regresi' } });
  wilayahAdmin = authUser(w.id, [], 'REGIONAL_ADMIN');
  roleAssignUsers.push(a.id, w.id);
});
after(async () => {
  await prisma.auditLog.deleteMany({ where: { actorId: { in: roleAssignUsers } } });
  await prisma.globalRoleAssignment.deleteMany({ where: { userId: { in: roleAssignUsers } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

async function publik(name: string, kecamatan: string) {
  const k = await makeKomunitas(prisma);
  return prisma.komunitas.update({
    where: { id: k.id },
    data: { name, kecamatan, kelurahan: 'Kel Uji', verificationStatus: 'APPROVED' }
  });
}

describe('helper teks-like', () => {
  it('escapeLike_meloloskan_backslash_persen_garis_bawah', () => {
    assert.equal(escapeLike('a\\b%c_d'), 'a\\\\b\\%c\\_d');
    assert.equal(escapeLike('\\'), '\\\\');
    assert.equal(escapeLike('biasa'), 'biasa');
  });
  it('bentuk_filter', () => {
    assert.deepEqual(ilikeContains('a_'), { contains: 'a\\_', mode: 'insensitive' });
    assert.deepEqual(ilikeEquals('%'), { equals: '\\%', mode: 'insensitive' });
    assert.deepEqual(emailInsensitive(' A_b@X.test '), { equals: 'a\\_b@x.test', mode: 'insensitive' });
  });
});

describe('pencarian dan filter teks: literal, tidak 500', () => {
  for (const v of NILAI) {
    it(`jelajah_kecamatan_dan_search_literal: ${JSON.stringify(v)}`, async () => {
      const t = tag();
      const pengganti = v.replace(/[\\%_]/g, 'Z');
      const target = await publik(`${t}${v}`, `${t}${v}`);
      const bayangan = await publik(`${t}${pengganti}`, `${t}${pengganti}`);
      const pengguna = authUser((await makeUser(prisma)).id, []);

      // equals tidak peka huruf: huruf besar tetap cocok; wildcard tidak boleh mencocokkan bayangan.
      const eq = await komunitasService.jelajah(pengguna, { kecamatan: `${t}${v}`.toUpperCase(), pageSize: 50 });
      const eqIds = eq.items.map((i) => i.id);
      assert.ok(eqIds.includes(target.id), 'target ditemukan lewat kecamatan');
      assert.ok(!eqIds.includes(bayangan.id), 'bayangan tidak ikut (bukan wildcard)');

      const ct = await komunitasService.jelajah(pengguna, { search: `${t}${v}`, pageSize: 50 });
      const ctIds = ct.items.map((i) => i.id);
      assert.ok(ctIds.includes(target.id), 'target ditemukan lewat search');
      assert.ok(!ctIds.includes(bayangan.id), 'bayangan tidak ikut lewat search');
    });
  }

  it('nilai_tunggal_di_semua_rute_pencarian_layanan_tidak_melempar_galat_non_http', async () => {
    const audit = new AuditLogService(prisma);
    const ringkasan = new WasteTransactionsRingkasanService(prisma);
    const users = new UsersService(prisma, {
      assertStillGlobalAdmin: async () => undefined,
      invalidateSessions: async () => undefined
    } as unknown as AuthService);
    const pengguna = authUser((await makeUser(prisma)).id, []);
    for (const v of NILAI) {
      await audit.list({ search: v } as never, superAdmin);
      await ringkasan.summary({ search: v } as never, superAdmin);
      await users.list({ search: v } as never, superAdmin.id);
      await komunitasService.list({ search: v, kecamatan: v } as never);
      await komunitasService.jelajah(pengguna, { search: v, kecamatan: v });
    }
  });
});

describe('jaring pengaman filter: galat Postgres kelas 22', () => {
  const galat = (message: string) => Object.assign(new Error(message), { name: 'PrismaClientUnknownRequestError' });
  it('22025_dari_mesin_kueri_dan_kueri_mentah_dianggap_galat_input', () => {
    const mesin = galat(
      'Error occurred during query execution:\nConnectorError(... PostgresError { code: "22025", message: "LIKE pattern must not end with escape character" ...'
    );
    assert.equal(kodePostgresKelas22(mesin), '22025');
    assert.equal(isGalatInputDatabase(mesin), true);
    assert.equal(isGalatInputDatabase(galat('Raw query failed. Code: `22P02`. Message: invalid input')), true);
  });
  it('galat_tak_dikenal_atau_kelas_lain_tetap_500', () => {
    assert.equal(isGalatInputDatabase(galat('PostgresError { code: "40001", message: "serialization" }')), false);
    assert.equal(isGalatInputDatabase(galat('koneksi putus')), false);
    assert.equal(isGalatInputDatabase(Object.assign(new Error('code: "22025"'), { name: 'Error' })), false);
  });
});

describe('ekspor menulis jejak: komunitasId divalidasi sebelum menulis', () => {
  const AKSI = ['AUDIT_LOGS_EXPORTED', 'REWARD_REDEMPTIONS_EXPORTED', 'WASTE_TRANSACTIONS_EXPORTED', 'REPORT_EXPORTED'];
  const jejak = (actorId: string) => prisma.auditLog.count({ where: { actorId, action: { in: AKSI } } });

  function jalur() {
    const notif = { notify: async () => undefined } as never;
    const rewards = new RewardsService(prisma, new PointsWalletService(prisma), notif);
    const audit = new AuditLogService(prisma);
    const ringkasan = new WasteTransactionsRingkasanService(prisma);
    const laporan = new ReportsExportService(new ReportsService(prisma), prisma);
    return {
      'audit-logs/export': (u: AuthUser, id: string) => audit.exportCsv({ komunitasId: id } as never, u),
      'rewards/redemptions/export': (u: AuthUser, id: string) => rewards.exportRedemptions({ komunitasId: id } as never, u, 'csv'),
      'waste-transactions/export (csv)': (u: AuthUser, id: string) => ringkasan.exportCsv({ komunitasId: id } as never, u),
      'waste-transactions/export (xlsx)': (u: AuthUser, id: string) => ringkasan.exportFile({ komunitasId: id } as never, u, 'xlsx'),
      'reports/export': (u: AuthUser, id: string) => laporan.export({ format: 'csv', bagian: 'ringkasan', komunitasId: id }, u)
    };
  }

  it('komunitas_tak_ada_404_dan_tidak_ada_baris_jejak_tertulis', async () => {
    const sebelum = await jejak(superAdmin.id);
    for (const [nama, jalan] of Object.entries(jalur())) {
      await assert.rejects(
        jalan(superAdmin, ID_TAK_ADA),
        (e: unknown) => e instanceof NotFoundException && /Komunitas tidak ditemukan/.test(e.message),
        nama
      );
    }
    assert.equal(await jejak(superAdmin.id), sebelum);
  });

  it('komunitas_ada_tetap_berhasil_dan_menulis_satu_jejak_per_ekspor', async () => {
    const k = await publik(`Eks ${tag()}`, 'Kecamatan Uji Ekspor');
    const sebelum = await jejak(superAdmin.id);
    const rute = Object.values(jalur());
    for (const jalan of rute) await jalan(superAdmin, k.id);
    assert.equal(await jejak(superAdmin.id), sebelum + rute.length);
  });

  it('admin_wilayah_komunitas_di_luar_wilayah_atau_tak_ada_403', async () => {
    const luar = await publik(`Luar ${tag()}`, 'Kecamatan Lain');
    const sebelum = await jejak(wilayahAdmin.id);
    for (const [nama, jalan] of Object.entries(jalur())) {
      for (const id of [luar.id, ID_TAK_ADA]) {
        await assert.rejects(jalan(wilayahAdmin, id), (e: unknown) => e instanceof ForbiddenException, `${nama} ${id}`);
      }
    }
    assert.equal(await jejak(wilayahAdmin.id), sebelum);
  });
});

describe('pesan menonaktifkan staf terakhir menyebut peran yang benar', () => {
  it('pengurus_terakhir_per_baris_dan_per_orang_dan_akun_menyebut_Pengurus', async () => {
    const k0 = await makeKomunitas(prisma, 3);
    const k = await prisma.komunitas.update({ where: { id: k0.id }, data: { verificationStatus: 'APPROVED' } });
    const tunggal = await makeUser(prisma);
    const tm = await makeMembership(prisma, tunggal.id, k.id, 'PENGURUS');
    const pesanPengurus = (e: unknown) =>
      e instanceof BadRequestException && /Pengurus terakhir/.test(e.message) && !/petugas terakhir/.test(e.message);

    await assert.rejects(
      komunitasService.updateMemberStatusByUser(
        k.id,
        tunggal.id,
        { status: 'INACTIVE', reason: 'Alasan admin lengkap' } as never,
        superAdmin
      ),
      pesanPengurus
    );
    await assert.rejects(
      komunitasService.updateMemberStatus(k.id, tm.id, { status: 'INACTIVE', reason: 'Alasan admin lengkap' } as never, superAdmin),
      pesanPengurus
    );
  });
});
