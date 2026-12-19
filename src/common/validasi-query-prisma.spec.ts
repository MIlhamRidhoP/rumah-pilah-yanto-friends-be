/**
 * Query tak sah tidak boleh sampai ke Prisma (log "Galat input database dijadikan 400"). Tiap rute GET yang pernah mencatat
 * PrismaClientValidationError dipanggil lewat pipa global sungguhan + controller sungguhan + service sungguhan (rumahpilah_test),
 * dengan nilai aneh (enum tak dikenal, angka negatif/pecahan/raksasa, tanggal tak sah, boolean aneh).
 * Aturan: galat apa pun yang BUKAN HttpException (mis. PrismaClientValidationError, TypeError) = gagal; enum/angka/tanggal/boolean tak sah = 400.
 * Jalankan: pnpm test:validasi-query (lewat pembungkus uji).
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException, HttpException, type ArgumentMetadata } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { AuthUser } from '@green-community/types';
import { AdminA5Controller } from '../admin/admin-a5.controller';
import { AdminA5Service } from '../admin/admin-a5.service';
import { AdminSavedReportsService } from '../admin/admin-saved-reports.service';
import type { AuthService } from '../auth/auth.service';
import { CommunityFeedController } from '../community-feed/community-feed.controller';
import { CommunityFeedService } from '../community-feed/community-feed.service';
import { EventsController } from '../events/events.controller';
import { EventsService } from '../events/events.service';
import { KomunitasController } from '../komunitas/komunitas.controller';
import { KomunitasService } from '../komunitas/komunitas.service';
import { NotificationsController } from '../notifications/notifications.controller';
import { NotificationsService } from '../notifications/notifications.service';
import { PointRulesService } from '../point-rules/point-rules.service';
import type { PrismaService } from '../prisma/prisma.service';
import { ProcessingController } from '../processing/processing.controller';
import { ProcessingService } from '../processing/processing.service';
import { SavingsController } from '../savings/savings.controller';
import { SavingsService } from '../savings/savings.service';
import { authUser, cleanupFixtures, createTestPrisma, fakeConfig, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { WasteCatalogController } from '../waste-catalog/waste-catalog.controller';
import { WasteCatalogService } from '../waste-catalog/waste-catalog.service';
import { pipaGlobal } from './pipa-global';
import { parseTanggalQuery } from './query-validasi';
import { parseReportRange } from '../reports/reports.service';
import { pagingOf } from '../admin/admin-range';
import { QueryWasteTransactionsDto } from '../waste-transactions/dto/query-waste-transactions.dto';
import { QueryAuditLogsDto } from '../audit-log/dto/query-audit-logs.dto';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import {
  JelajahQueryDto,
  ListDeletedQueryDto,
  ListJoinRequestsQueryDto,
  ListKomunitasQueryDto,
  ListMembersQueryDto
} from '../komunitas/dto/query-komunitas.dto';
import { ListWithdrawalRequestsQueryDto } from '../savings/dto/list-withdrawal-requests-query.dto';
import { ListCatalogQueryDto } from '../waste-catalog/dto/list-catalog-query.dto';
import { ListNotificationsQueryDto } from '../notifications/dto/list-notifications-query.dto';
import { ListPostsQueryDto, ListRatingsQueryDto } from '../community-feed/dto/list-query.dto';
import { ListEventsQueryDto } from '../events/dto/list-events-query.dto';
import { QueryProcessingRecordsDto } from '../processing/dto/query-processing.dto';

let prisma: PrismaService;
let kId: string;
let pengurus: AuthUser;
let admin: AuthUser;
let anggota: AuthUser;
const userIds: string[] = [];

/** Nilai aneh umum untuk SEMUA kunci query: tak ada yang boleh menimbulkan galat non-HTTP. */
const ANEH = [
  'zzz',
  'ZZZ',
  '-1',
  '0',
  'abc',
  '1.5',
  '1e9',
  '99999999999999',
  '2147483648',
  'NaN',
  'Infinity',
  'maybe',
  'bukan-tanggal',
  '2026-13-45',
  '2026-02-30',
  ' ',
  '%',
  // Wilayah LIKE/ILIKE: `\` di ujung nilai memicu Postgres 22025 (500); `%`/`_` tidak boleh jadi wildcard.
  '\\',
  'a\\',
  '_',
  '\\%',
  '100%',
  'a_b'
];

/** Menjalankan satu handler seperti Nest: ambil argumen dari metadata rute, lewatkan pipa global, panggil metodenya. */
async function panggil(
  ctrl: object,
  metode: string,
  query: Record<string, string>,
  param: Record<string, string>,
  user: AuthUser,
  dto?: unknown
) {
  const ctor = (ctrl as { constructor: new (...a: never[]) => object }).constructor;
  const meta = Reflect.getMetadata('__routeArguments__', ctor, metode) as Record<string, { index: number; data?: string }> | undefined;
  // tsx (esbuild) tidak menerbitkan design:paramtypes; Nest sungguhan (tsc) menerbitkannya. Metatype @Query() DTO diberikan lewat `dto`.
  const tipe = (Reflect.getMetadata('design:paramtypes', Object.getPrototypeOf(ctrl), metode) as unknown[] | undefined) ?? [];
  const args: unknown[] = [];
  for (const [kunci, { index, data }] of Object.entries(meta ?? {})) {
    const jenis = kunci.split(':')[0];
    let nilai: unknown;
    let type: ArgumentMetadata['type'];
    if (jenis === '4') {
      type = 'query';
      nilai = data ? query[data] : { ...query };
    } else if (jenis === '5') {
      type = 'param';
      nilai = data ? param[data] : param;
    } else {
      args[index] = user; // CurrentUser
      continue;
    }
    const md: ArgumentMetadata = { type, data, metatype: (tipe[index] ?? (type === 'query' && !data ? dto : undefined)) as never };
    for (const p of pipaGlobal()) nilai = await p.transform(nilai, md);
    args[index] = nilai;
  }
  return (ctrl as Record<string, (...a: unknown[]) => unknown>)[metode](...args);
}

/** Hasil: 'ok' | status HTTP | 'GALAT:<nama>' untuk galat non-HTTP. */
async function hasil(
  ctrl: object,
  metode: string,
  query: Record<string, string>,
  param: Record<string, string>,
  user: AuthUser,
  dto?: unknown
): Promise<string | number> {
  try {
    await panggil(ctrl, metode, query, param, user, dto);
    return 'ok';
  } catch (e) {
    if (e instanceof HttpException) return e.getStatus();
    return `GALAT:${(e as Error)?.name}: ${
      String((e as Error)?.message)
        .split('\n')
        .filter(Boolean)
        .slice(-1)[0]
    }`;
  }
}

interface Rute {
  nama: string;
  ctrl: () => object;
  metode: string;
  param?: () => Record<string, string>;
  /** Query wajib yang selalu dikirim (mis. komunitasId). */
  dasar?: Record<string, string>;
  user: () => AuthUser;
  /** Kelas DTO untuk @Query() (metatype). */
  dto?: unknown;
  /** Semua kunci query rute ini. */
  kunci: string[];
  /** Kunci enum: nilai di luar daftar harus 400. */
  enum?: Record<string, string[]>;
  angka?: string[];
  tanggal?: string[];
  bool?: string[];
}

const RUTE: Rute[] = [];
const tambah = (r: Rute) => RUTE.push(r);

before(async () => {
  prisma = await createTestPrisma();
  const k = await makeKomunitas(prisma);
  kId = k.id;
  const up = await makeUser(prisma);
  const um = await makeMembership(prisma, up.id, kId, 'PENGURUS');
  pengurus = authUser(up.id, [{ membershipId: um.id, komunitasId: kId, role: 'PENGURUS' }]);
  const ua = await makeUser(prisma);
  const ma = await makeMembership(prisma, ua.id, kId, 'ANGGOTA');
  anggota = authUser(ua.id, [{ membershipId: ma.id, komunitasId: kId, role: 'ANGGOTA' }]);
  const ug = await makeUser(prisma);
  userIds.push(ug.id);
  await prisma.globalRoleAssignment.create({ data: { userId: ug.id, role: 'SUPER_ADMIN', regionScope: null } });
  admin = authUser(ug.id, [], 'SUPER_ADMIN');

  const authStub = { assertStillGlobalAdmin: async () => undefined, invalidateSessions: async () => undefined } as unknown as AuthService;
  const notif = new NotificationsService(prisma);
  const katalog = new WasteCatalogService(prisma);
  const komunitasCtrl = new KomunitasController(new KomunitasService(prisma, authStub, notif, katalog), {} as never);
  const savingsCtrl = new SavingsController(new SavingsService(prisma, fakeConfig({})));
  const katalogCtrl = new WasteCatalogController(katalog, {} as never);
  const notifCtrl = new NotificationsController(notif);
  const feedCtrl = new CommunityFeedController(new CommunityFeedService(prisma));
  const eventsCtrl = new EventsController(new EventsService(prisma, new EventEmitter2(), new PointRulesService(prisma)));
  const adminCtrl = new AdminA5Controller(new AdminA5Service(prisma), new AdminSavedReportsService(prisma));
  const procCtrl = new ProcessingController(new ProcessingService(prisma));
  const pk = () => ({ komunitasId: kId });

  tambah({
    nama: 'GET /komunitas/:id/members',
    ctrl: () => komunitasCtrl,
    metode: 'listMembers',
    dto: ListMembersQueryDto,
    param: pk,
    user: () => pengurus,
    kunci: ['role', 'page', 'pageSize'],
    enum: { role: ['ANGGOTA', 'PETUGAS', 'PENGURUS'] },
    angka: ['page', 'pageSize']
  });
  tambah({
    nama: 'GET /komunitas/:id/join-requests',
    ctrl: () => komunitasCtrl,
    metode: 'listJoinRequests',
    dto: ListJoinRequestsQueryDto,
    param: pk,
    user: () => pengurus,
    kunci: ['status'],
    enum: { status: ['PENDING', 'APPROVED', 'REJECTED'] }
  });
  tambah({
    nama: 'GET /savings/komunitas/:id/withdrawal-requests',
    ctrl: () => savingsCtrl,
    metode: 'listKomunitasWithdrawalRequests',
    dto: ListWithdrawalRequestsQueryDto,
    param: pk,
    user: () => pengurus,
    kunci: ['status'],
    enum: { status: ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'] }
  });
  tambah({
    nama: 'GET /waste-catalog',
    ctrl: () => katalogCtrl,
    metode: 'list',
    dto: ListCatalogQueryDto,
    user: () => pengurus,
    kunci: ['komunitasId', 'category', 'status', 'search', 'sortBy', 'sortOrder', 'page', 'pageSize'],
    enum: {
      category: ['PLASTIK', 'KERTAS', 'BESI', 'LOGAM', 'SENG_KAWAT', 'KACA', 'ELEKTRONIK', 'ORGANIK', 'LAIN'],
      status: ['ACTIVE', 'PENDING', 'ARCHIVED'],
      sortBy: ['sku', 'name', 'category', 'currentPrice', 'updatedAt'],
      sortOrder: ['asc', 'desc']
    },
    angka: ['page', 'pageSize']
  });
  tambah({
    nama: 'GET /notifications',
    ctrl: () => notifCtrl,
    metode: 'list',
    dto: ListNotificationsQueryDto,
    user: () => anggota,
    kunci: ['page', 'pageSize'],
    angka: ['page', 'pageSize']
  });
  tambah({
    nama: 'GET /komunitas/jelajah',
    ctrl: () => komunitasCtrl,
    metode: 'jelajah',
    dto: JelajahQueryDto,
    user: () => anggota,
    kunci: ['search', 'kecamatan', 'page', 'pageSize'],
    angka: ['page', 'pageSize']
  });
  tambah({
    nama: 'GET /komunitas (pengguna)',
    ctrl: () => komunitasCtrl,
    metode: 'list',
    dto: ListKomunitasQueryDto,
    user: () => anggota,
    kunci: ['search', 'verificationStatus', 'kecamatan', 'suspended', 'sortBy', 'sortOrder', 'page', 'pageSize'],
    enum: { verificationStatus: ['PENDING', 'REVIEW', 'APPROVED', 'REJECTED'], sortOrder: ['asc', 'desc'] },
    angka: ['page', 'pageSize'],
    bool: ['suspended']
  });
  tambah({
    nama: 'GET /komunitas (admin)',
    ctrl: () => komunitasCtrl,
    metode: 'list',
    dto: ListKomunitasQueryDto,
    user: () => admin,
    kunci: [
      'search',
      'verificationStatus',
      'kecamatan',
      'suspended',
      'sortBy',
      'sortOrder',
      'page',
      'pageSize',
      'dateFrom',
      'dateTo',
      'rewardDisplay',
      'attention'
    ],
    enum: {
      verificationStatus: ['PENDING', 'REVIEW', 'APPROVED', 'REJECTED'],
      sortOrder: ['asc', 'desc'],
      rewardDisplay: ['POINTS', 'RUPIAH', 'BOTH']
    },
    angka: ['page', 'pageSize'],
    tanggal: ['dateFrom', 'dateTo'],
    bool: ['suspended', 'attention']
  });
  tambah({
    nama: 'GET /komunitas/deleted',
    ctrl: () => komunitasCtrl,
    metode: 'listDeleted',
    dto: ListDeletedQueryDto,
    user: () => admin,
    kunci: ['search', 'sortBy', 'sortOrder', 'page', 'pageSize'],
    enum: { sortOrder: ['asc', 'desc'] },
    angka: ['page', 'pageSize']
  });
  tambah({
    nama: 'GET /community-feed/ratings',
    ctrl: () => feedCtrl,
    metode: 'listRatings',
    dto: ListRatingsQueryDto,
    dasar: { komunitasId: kId },
    user: () => anggota,
    kunci: ['page', 'pageSize'],
    angka: ['page', 'pageSize']
  });
  tambah({
    nama: 'GET /community-feed/posts',
    ctrl: () => feedCtrl,
    metode: 'listPosts',
    dto: ListPostsQueryDto,
    user: () => anggota,
    kunci: ['page', 'pageSize'],
    angka: ['page', 'pageSize']
  });
  tambah({
    nama: 'GET /events',
    ctrl: () => eventsCtrl,
    metode: 'list',
    dto: ListEventsQueryDto,
    user: () => anggota,
    kunci: ['when', 'scope', 'page', 'pageSize'],
    enum: { when: ['upcoming', 'past'], scope: ['GLOBAL', 'KOMUNITAS'] },
    angka: ['page', 'pageSize']
  });
  // Rute admin: pageSize di atas batas dipotong (perilaku lama), jadi hanya `page` yang wajib ditolak.
  tambah({
    nama: 'GET /admin/saved-reports',
    ctrl: () => adminCtrl,
    metode: 'listSaved',
    user: () => admin,
    kunci: ['page', 'pageSize'],
    angka: ['page']
  });
  tambah({
    nama: 'GET /admin/processing/records',
    ctrl: () => adminCtrl,
    metode: 'processing',
    user: () => admin,
    kunci: ['komunitasId', 'typeId', 'dateFrom', 'dateTo', 'search', 'page', 'pageSize'],
    angka: ['page'],
    tanggal: ['dateFrom', 'dateTo']
  });
  tambah({
    nama: 'GET /komunitas/:id/processing-records',
    ctrl: () => procCtrl,
    metode: 'listRecords',
    dto: QueryProcessingRecordsDto,
    param: pk,
    user: () => pengurus,
    kunci: ['page', 'pageSize', 'from', 'to'],
    angka: ['page', 'pageSize'],
    tanggal: ['from', 'to']
  });
});

after(async () => {
  await prisma.globalRoleAssignment.deleteMany({ where: { userId: { in: userIds } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('query tak sah tidak sampai ke Prisma', () => {
  it('semua_rute_tidak_pernah_melempar_galat_non_HTTP_untuk_nilai_aneh', async () => {
    const gagal: string[] = [];
    for (const r of RUTE) {
      for (const k of r.kunci) {
        for (const v of ANEH) {
          const h = await hasil(r.ctrl(), r.metode, { ...r.dasar, [k]: v }, r.param?.() ?? {}, r.user(), r.dto);
          if (typeof h === 'string' && h.startsWith('GALAT')) gagal.push(`${r.nama} ?${k}=${v} -> ${h}`);
        }
      }
    }
    assert.deepEqual(gagal, []);
  });

  it('enum_tak_dikenal_ditolak_400', async () => {
    const gagal: string[] = [];
    for (const r of RUTE) {
      for (const [k, sah] of Object.entries(r.enum ?? {})) {
        for (const v of ['zzz', sah[0].toLowerCase() === sah[0] ? sah[0].toUpperCase() : sah[0].toLowerCase()]) {
          const h = await hasil(r.ctrl(), r.metode, { ...r.dasar, [k]: v }, r.param?.() ?? {}, r.user(), r.dto);
          if (h !== 400) gagal.push(`${r.nama} ?${k}=${v} -> ${h}`);
        }
        for (const v of sah) {
          const h = await hasil(r.ctrl(), r.metode, { ...r.dasar, [k]: v }, r.param?.() ?? {}, r.user(), r.dto);
          if (h === 400) gagal.push(`${r.nama} ?${k}=${v} (sah) -> ${h}`);
        }
      }
    }
    assert.deepEqual(gagal, []);
  });

  it('angka_halaman_tak_sah_ditolak_400_dan_angka_sah_lolos', async () => {
    const gagal: string[] = [];
    for (const r of RUTE) {
      for (const k of r.angka ?? []) {
        for (const v of ['-1', '0', 'abc', '1.5', '99999999999', '2147483648', 'Infinity']) {
          const h = await hasil(r.ctrl(), r.metode, { ...r.dasar, [k]: v }, r.param?.() ?? {}, r.user(), r.dto);
          if (h !== 400) gagal.push(`${r.nama} ?${k}=${v} -> ${h}`);
        }
        const sah = await hasil(r.ctrl(), r.metode, { ...r.dasar, [k]: '2' }, r.param?.() ?? {}, r.user(), r.dto);
        if (sah !== 'ok') gagal.push(`${r.nama} ?${k}=2 -> ${sah}`);
      }
    }
    assert.deepEqual(gagal, []);
  });

  it('tanggal_dan_boolean_tak_sah_ditolak_400', async () => {
    const gagal: string[] = [];
    for (const r of RUTE) {
      for (const k of r.tanggal ?? []) {
        for (const v of ['bukan-tanggal', '2026-13-45', '2026-02-30']) {
          const h = await hasil(r.ctrl(), r.metode, { ...r.dasar, [k]: v }, r.param?.() ?? {}, r.user(), r.dto);
          if (h !== 400) gagal.push(`${r.nama} ?${k}=${v} -> ${h}`);
        }
      }
      for (const k of r.bool ?? []) {
        for (const v of ['maybe', 'yes', '2']) {
          const h = await hasil(r.ctrl(), r.metode, { ...r.dasar, [k]: v }, r.param?.() ?? {}, r.user(), r.dto);
          if (h !== 400) gagal.push(`${r.nama} ?${k}=${v} -> ${h}`);
        }
        for (const v of ['true', 'false']) {
          const h = await hasil(r.ctrl(), r.metode, { ...r.dasar, [k]: v }, r.param?.() ?? {}, r.user(), r.dto);
          if (h === 400) gagal.push(`${r.nama} ?${k}=${v} (sah) -> ${h}`);
        }
      }
    }
    assert.deepEqual(gagal, []);
  });

  it('pesan_400_menyebut_nama_parameter', async () => {
    const r = RUTE.find((x) => x.nama === 'GET /komunitas/:id/members')!;
    await assert.rejects(
      () => panggil(r.ctrl(), r.metode, { role: 'zzz' }, { komunitasId: kId }, pengurus, r.dto),
      (e: unknown) => e instanceof BadRequestException && /role/i.test(JSON.stringify(e.getResponse()))
    );
  });
});

describe('pola serupa di rute lain: tanggal dan halaman tak sah ditolak sebelum Prisma', () => {
  it('parseTanggalQuery_menolak_tanggal_tak_ada_bukan_tanggal_dan_tahun_ekstrem', () => {
    for (const bad of [
      'bukan-tanggal',
      '2026-02-30',
      '2026-13-01',
      '+275760-09-13T00:00:00Z',
      '-000001-01-01T00:00:00Z',
      '1800-01-01',
      '2300-01-01'
    ]) {
      assert.throws(() => parseTanggalQuery(bad, 'dateFrom'), BadRequestException, bad);
    }
    assert.equal(parseTanggalQuery('2026-12-17', 'x').toISOString(), '2026-12-17T00:00:00.000Z');
    assert.equal(parseTanggalQuery('2026-12-17', 'x', true).toISOString(), '2026-12-17T23:59:59.999Z');
    assert.equal(parseTanggalQuery('2026-12-17T10:00:00Z', 'x').toISOString(), '2026-12-17T10:00:00.000Z');
  });

  it('parseReportRange_dipakai_dashboard_dan_laporan_menolak_tanggal_tak_ada', () => {
    assert.throws(() => parseReportRange('2026-02-30', undefined), BadRequestException);
    assert.throws(() => parseReportRange(undefined, '+275760-09-13T00:00:00Z'), BadRequestException);
    assert.doesNotThrow(() => parseReportRange('2026-12-01', '2026-12-17'));
  });

  it('pagingOf_admin_menolak_page_tak_sah_dan_raksasa_pageSize_dipotong', () => {
    for (const bad of ['0', '-1', 'abc', '1.5', '99999999999', '1e9']) assert.throws(() => pagingOf(bad, '20'), BadRequestException, bad);
    assert.deepEqual(pagingOf(undefined, undefined), { page: 1, pageSize: 20 });
    assert.deepEqual(pagingOf('3', '9999'), { page: 3, pageSize: 100 });
    assert.deepEqual(pagingOf('', ''), { page: 1, pageSize: 20 });
  });

  it('dto_daftar_setoran_dan_audit_menolak_tanggal_tak_sah_dan_menerima_ISO', async () => {
    for (const Dto of [QueryWasteTransactionsDto, QueryAuditLogsDto] as const) {
      for (const bad of ['bukan-tanggal', '2026-02-30', '+275760-09-13T00:00:00Z']) {
        const e = await validate(plainToInstance(Dto, { dateFrom: bad }));
        assert.ok(
          e.some((x) => x.property === 'dateFrom'),
          `${Dto.name} ${bad}`
        );
      }
      for (const ok of ['2026-12-01', '2026-12-01T00:00:00.000Z']) {
        const e = await validate(plainToInstance(Dto, { dateFrom: ok, dateTo: ok }));
        assert.ok(!e.some((x) => x.property === 'dateFrom' || x.property === 'dateTo'), `${Dto.name} ${ok}`);
      }
    }
  });

  it('page_raksasa_ditolak_di_semua_dto_daftar_yang_ada', async () => {
    for (const Dto of [
      QueryWasteTransactionsDto,
      QueryAuditLogsDto,
      ListNotificationsQueryDto,
      ListEventsQueryDto,
      ListPostsQueryDto,
      ListRatingsQueryDto
    ]) {
      const e = await validate(plainToInstance(Dto as never, { page: '99999999999', komunitasId: 'k' } as never));
      assert.ok(
        e.some((x) => x.property === 'page'),
        (Dto as { name: string }).name
      );
    }
  });
});
