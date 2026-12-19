/**
 * Review kode batch 2 (B-1 s.d. B-10, K7): input aneh menjadi 400 (bukan 500), berat setoran, aturan sandi, peringkat anggota,
 * kolom internal komunitas, Cache-Control, guard staf sebelum validasi. Bagian DB berjalan di rumahpilah_test.
 * Jalankan: pnpm test:review-batch2 (lewat pembungkus uji).
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ArgumentsHost, BadRequestException, ExecutionContext, ForbiddenException, HttpException, ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { GlobalRole, KomunitasRole, type AuthUser } from '@green-community/types';
import { ChangePasswordDto } from '../auth/dto/change-password.dto';
import { UpdateProfileDto } from '../auth/dto/update-profile.dto';
import { CreateCommentDto } from '../community-feed/dto/create-comment.dto';
import { SetExchangeRateDto } from '../exchange-rates/dto/set-exchange-rate.dto';
import { UpdateKomunitasDto } from '../komunitas/dto/update-komunitas.dto';
import { CreateWithdrawalRequestDto } from '../savings/dto/create-withdrawal-request.dto';
import { CreateWithdrawalDto } from '../savings/dto/create-withdrawal.dto';
import { toAuthUser } from '../auth/auth-user.mapper';
import { RewardsService } from '../rewards/rewards.service';
import { AuthService } from '../auth/auth.service';
import { KomunitasService } from '../komunitas/komunitas.service';
import { LeaderboardService } from '../leaderboard/leaderboard.service';
import { PerluStaf, PerluStafGuard } from './guards/perlu-staf.guard';
import { HttpExceptionFilter } from './filters/http-exception.filter';
import { noStoreApiMiddleware } from './http/no-store';
import { InputAnehPipe } from './query-string.pipe';
import { sandiBaruValid, sandiTerlaluUmum } from './sandi';
import { validationExceptionFactory } from './validation-messages';
import type { PrismaService } from '../prisma/prisma.service';
import {
  authUser,
  buildWasteService,
  cleanupFixtures,
  createTestPrisma,
  makeCatalogItem,
  makeKomunitas,
  makeMembership,
  makeUser,
  trackDeposit
} from '../savings/test-support';

const validation = new ValidationPipe({ whitelist: true, transform: true, exceptionFactory: validationExceptionFactory });
const aneh = new InputAnehPipe();

/** Menjalankan rantai pipa global yang sama dengan main.ts (InputAnehPipe lalu ValidationPipe) untuk body DTO. */
async function kirim(metatype: new () => object, body: unknown): Promise<'ok' | number> {
  try {
    aneh.transform(body, { type: 'body', metatype });
    await validation.transform(body, { type: 'body', metatype });
    return 'ok';
  } catch (e) {
    if (e instanceof HttpException) return e.getStatus();
    throw e;
  }
}

describe('B-1: input aneh menjadi 400, bukan 500', () => {
  it('a_nominal_dan_kurs_1e-9_ditolak', async () => {
    for (const amount of [1e-9, 1e-7, 0, -5, 1e21, 99_999_999_999_999]) {
      assert.equal(await kirim(CreateWithdrawalRequestDto, { amount }), 400, `request ${amount}`);
      assert.equal(await kirim(CreateWithdrawalDto, { amount, requestId: '5b1c0d2e-9f3a-4c1b-8d7e-1a2b3c4d5e6f' }), 400, `tarik ${amount}`);
    }
    assert.equal(await kirim(CreateWithdrawalRequestDto, { amount: 1500.5 }), 'ok');
    assert.equal(await kirim(SetExchangeRateDto, { rupiahPerPoint: 1e-9 }), 400);
    assert.equal(await kirim(SetExchangeRateDto, { rupiahPerPoint: 100, pointRatePercent: 1e-9 }), 400);
    assert.equal(await kirim(SetExchangeRateDto, { rupiahPerPoint: 100, pointRatePercent: 10 }), 'ok');
  });

  it('b_null_pada_kolom_wajib_ditolak_dan_null_yang_sah_tetap_boleh', async () => {
    assert.equal(await kirim(UpdateKomunitasDto, { unusualWeightKg: null }), 400);
    assert.equal(await kirim(UpdateKomunitasDto, { backdateLimitDays: null }), 400);
    assert.equal(await kirim(UpdateKomunitasDto, { backdateLimitDays: 1e-9 }), 400);
    assert.equal(await kirim(UpdateKomunitasDto, { unusualWeightKg: 1e-9 }), 400);
    assert.equal(await kirim(UpdateKomunitasDto, { name: null }), 400);
    assert.equal(await kirim(UpdateKomunitasDto, { rewardDisplay: null }), 400);
    assert.equal(await kirim(UpdateKomunitasDto, { maxPetugas: null, withdrawMinAmount: null, contactMembershipId: null }), 'ok');
    assert.equal(await kirim(UpdateKomunitasDto, { backdateLimitDays: 14 }), 'ok');
    assert.equal(await kirim(UpdateProfileDto, { name: null }), 400);
    assert.equal(await kirim(UpdateProfileDto, { phonePublic: null }), 400);
    assert.equal(await kirim(UpdateProfileDto, { phone: null, avatarUrl: null }), 'ok');
    assert.equal(await kirim(UpdateProfileDto, { name: 'Budi Santoso' }), 'ok');
  });

  it('c_komentar_parentId_kosong_ditolak', async () => {
    assert.equal(await kirim(CreateCommentDto, { content: 'halo', parentId: '' }), 400);
    assert.equal(await kirim(CreateCommentDto, { content: 'halo', parentId: 'abc123' }), 'ok');
    assert.equal(await kirim(CreateCommentDto, { content: 'halo' }), 'ok');
  });

  it('d_karakter_nul_di_string_mana_pun_ditolak_di_body_query_dan_param', () => {
    const nul = 'a\u0000b';
    for (const [type, value] of [
      ['body', { content: nul }],
      ['body', { a: { b: [{ c: nul }] } }],
      ['body', { [nul]: 'x' }],
      ['query', nul],
      ['param', nul]
    ] as const) {
      assert.throws(() => aneh.transform(value, { type } as never), BadRequestException, JSON.stringify(value));
    }
    assert.doesNotThrow(() => aneh.transform({ content: 'normal', n: 12.5, list: ['a', 1] }, { type: 'body' }));
    assert.throws(() => aneh.transform({ n: 1e-9 }, { type: 'body' }), BadRequestException);
    assert.throws(() => aneh.transform({ n: 1e21 }, { type: 'body' }), BadRequestException);
  });

  it('e_filter_memetakan_galat_input_prisma_dan_postgres_ke_400_dan_galat_lain_tetap_500', () => {
    const jalankan = (err: unknown) => {
      const out: { status?: number; body?: { message: string } } = {};
      const res = {
        status(s: number) {
          out.status = s;
          return this;
        },
        json(b: { message: string }) {
          out.body = b;
        },
        getHeader: () => undefined
      };
      const host = { switchToHttp: () => ({ getResponse: () => res }) } as unknown as ArgumentsHost;
      new HttpExceptionFilter().catch(err, host);
      return out;
    };
    const prismaErr = (name: string, code?: string, meta?: object) => Object.assign(new Error('x'), { name, code, meta });
    for (const e of [
      prismaErr('PrismaClientKnownRequestError', 'P2000'),
      prismaErr('PrismaClientKnownRequestError', 'P2003'),
      prismaErr('PrismaClientKnownRequestError', 'P2023'),
      prismaErr('PrismaClientKnownRequestError', 'P2011'),
      prismaErr('PrismaClientValidationError'),
      prismaErr('PrismaClientKnownRequestError', 'P2010', { code: '22P05' }),
      prismaErr('PrismaClientKnownRequestError', 'P2010', { code: '22021' })
    ]) {
      const r = jalankan(e);
      assert.equal(r.status, 400, String((e as { code?: string }).code ?? e.name));
      assert.equal(r.body?.message, 'Data yang dikirim tidak valid');
    }
    assert.equal(jalankan(prismaErr('PrismaClientKnownRequestError', 'P2002')).status, 500, 'unik = bukan input aneh');
    assert.equal(jalankan(new Error('boom')).status, 500);
    assert.equal(jalankan(new BadRequestException('x')).status, 400);
  });
});

describe('B-10: nama menolak karakter kendali, bidi, dan lebar-nol', () => {
  it('nama_profil', async () => {
    for (const ch of ['\u202E', '\u202A', '\u2066', '\u2069', '\u200B', '\u200C', '\u200D', '\uFEFF', '\u0007', '\u0085', '\n']) {
      assert.equal(await kirim(UpdateProfileDto, { name: `Bu${ch}di` }), 400, `U+${ch.charCodeAt(0).toString(16)}`);
    }
    assert.equal(await kirim(UpdateProfileDto, { name: 'Budi Ñandú' }), 'ok');
    assert.equal(await kirim(UpdateKomunitasDto, { name: 'Bank\u200BSampah' }), 400);
  });
});

describe('B-4: aturan sandi baru', () => {
  it('lemah_ditolak', () => {
    for (const lemah of [
      '        ', // hanya spasi
      '  abc  ', // < 8 setelah dipangkas
      'aaaaaaaa',
      '12345678',
      '87654321',
      'abcdefgh',
      'ABCDEFGH',
      'Aaaa1111',
      'abababab',
      'qwertyui',
      'asdfghjk',
      'Password1',
      'Password1!',
      'Qwerty123',
      'admin123',
      'Admin2026',
      'rumahpilah',
      'RumahPilah2026!',
      'banksampah',
      'BankSampah123',
      'p@ssw0rd'
    ]) {
      assert.equal(sandiBaruValid(lemah), false, JSON.stringify(lemah));
    }
    assert.equal(sandiTerlaluUmum('Password1'), true);
  });

  it('kuat_diterima', () => {
    for (const kuat of ['Jeruk#Manis42', 'kopi-susu-gula-aren', 'Tr0pis!Bandung_7', 'seroja biru 9182']) {
      assert.equal(sandiBaruValid(kuat), true, kuat);
    }
  });

  it('dto_ganti_sandi_memakai_panjang_efektif', async () => {
    assert.equal(await kirim(ChangePasswordDto, { currentPassword: 'lama12345', newPassword: '        ' }), 400);
    assert.equal(await kirim(ChangePasswordDto, { currentPassword: 'lama12345', newPassword: ' abc    ' }), 400);
    assert.equal(await kirim(ChangePasswordDto, { currentPassword: 'lama12345', newPassword: 'Jeruk#Manis42' }), 'ok');
  });
});

describe('B-9: Cache-Control no-store untuk /api', () => {
  it('api_no_store_uploads_tidak', () => {
    const mw = noStoreApiMiddleware();
    const jalan = (url: string) => {
      const headers: Record<string, string> = {};
      let next = 0;
      mw({ originalUrl: url } as never, { setHeader: (k: string, v: string) => (headers[k] = v) } as never, () => void next++);
      assert.equal(next, 1);
      return headers['Cache-Control'];
    };
    assert.equal(jalan('/api/savings/x/balance?a=1'), 'no-store');
    assert.equal(jalan('/API/Auth/me'), 'no-store');
    assert.equal(jalan('/api'), 'no-store');
    assert.equal(jalan('/uploads/avatars/a.png'), undefined);
    assert.equal(jalan('/apix/y'), undefined);
  });
});

describe('K7: peran dicek (403) sebelum validasi body (400)', () => {
  const guard = new PerluStafGuard(new Reflector());
  class Ctl {
    @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus atau Admin' })
    staf() {}
    @PerluStaf({ roles: ['PENGURUS'], admin: false, pesan: 'Penarikan saldo dicatat oleh Pengurus komunitas' })
    tarik() {}
    terbuka() {}
  }
  const ctx = (handler: () => void, user: Partial<AuthUser> | undefined) =>
    ({
      getHandler: () => handler,
      getClass: () => Ctl,
      switchToHttp: () => ({ getRequest: () => ({ user }) })
    }) as unknown as ExecutionContext;
  const m = (role: KomunitasRole) => ({ membershipId: 'm', komunitasId: 'k', komunitasName: 'K', role, memberCode: 'X' });

  it('tanpa_peran_403_dengan_pesan_jelas_peran_cocok_dan_admin_lolos', () => {
    const p = Ctl.prototype;
    assert.throws(() => guard.canActivate(ctx(p.staf, { memberships: [m(KomunitasRole.ANGGOTA)] })), ForbiddenException);
    assert.throws(() => guard.canActivate(ctx(p.staf, { memberships: [m(KomunitasRole.PETUGAS)] })), /Hanya Pengurus atau Admin/);
    assert.equal(guard.canActivate(ctx(p.staf, { memberships: [m(KomunitasRole.PENGURUS)] })), true);
    assert.equal(guard.canActivate(ctx(p.staf, { memberships: [], globalRole: GlobalRole.SUPER_ADMIN })), true);
    // tarik staf: Petugas dan Admin ditolak dengan pesan keputusan 2a.
    assert.throws(
      () => guard.canActivate(ctx(p.tarik, { memberships: [m(KomunitasRole.PETUGAS)] })),
      /Penarikan saldo dicatat oleh Pengurus komunitas/
    );
    assert.throws(() => guard.canActivate(ctx(p.tarik, { memberships: [], globalRole: GlobalRole.SUPER_ADMIN })), ForbiddenException);
    assert.equal(guard.canActivate(ctx(p.tarik, { memberships: [m(KomunitasRole.PENGURUS)] })), true);
    assert.equal(guard.canActivate(ctx(p.terbuka, { memberships: [] })), true, 'rute tanpa penanda tidak dibatasi');
  });

  it('rute_staf_terpasang_di_controller', async () => {
    const { SavingsController } = await import('../savings/savings.controller');
    const { MarketController } = await import('../market/market.controller');
    const { RewardsController } = await import('../rewards/rewards.controller');
    const { EventsController } = await import('../events/events.controller');
    const { WasteCatalogController } = await import('../waste-catalog/waste-catalog.controller');
    const r = new Reflector();
    const ada = (C: { prototype: object }, nama: string) => {
      const h = (C.prototype as Record<string, unknown>)[nama] as () => void;
      assert.ok(r.get('perluStaf', h), `${C.prototype.constructor.name}.${nama}`);
    };
    ada(SavingsController, 'withdraw');
    ada(SavingsController, 'resolveWithdrawalRequest');
    for (const n of ['createProduct', 'createProductFromProcessing', 'updateProduct', 'adjustStock']) ada(MarketController, n);
    for (const n of ['create', 'update', 'remove', 'bulkActive']) ada(RewardsController, n);
    for (const n of ['create', 'update', 'remove']) ada(EventsController, n);
    for (const n of ['create', 'update', 'updatePrice']) ada(WasteCatalogController, n);
  });
});

describe('B-2: GET /rewards/redemptions tanpa membershipId', () => {
  it('admin_tanpa_membershipId_400_jelas', async () => {
    const svc = Object.create(RewardsService.prototype) as RewardsService;
    const admin = { id: 'a', globalRole: GlobalRole.SUPER_ADMIN, memberships: [] } as unknown as AuthUser;
    await assert.rejects(
      svc.findRedemptions(undefined as never, admin),
      (e: unknown) => e instanceof BadRequestException && /redemptions\/manage/.test(e.message)
    );
    await assert.rejects(svc.findRedemptions('', admin), BadRequestException);
    await assert.rejects(svc.findRedemptions('m1', admin, Number.NaN, 20), BadRequestException);
    await assert.rejects(svc.findRedemptions('m1', admin, 1, 101), BadRequestException);
  });
});

// ---- Bagian dengan database ----

let prisma: PrismaService;
let svc: ReturnType<typeof buildWasteService>;
let leaderboard: LeaderboardService;
let komunitasSvc: KomunitasService;
const userIds: string[] = [];

before(async () => {
  prisma = await createTestPrisma();
  svc = buildWasteService(prisma, { ledgerWrite: false });
  (svc.service as unknown as { notifications: unknown }).notifications = { notify: async () => undefined };
  leaderboard = new LeaderboardService(prisma);
  const auth = new AuthService(prisma, null as never, null as never, null as never, null as never);
  komunitasSvc = new KomunitasService(
    prisma,
    auth,
    { notify: async () => undefined } as never,
    { syncCatalogWithFacilities: async () => undefined } as never
  );
});
after(async () => {
  await prisma.globalRoleAssignment.deleteMany({ where: { userId: { in: userIds } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

async function sesi(userId: string): Promise<AuthUser> {
  const u = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    include: { globalRoles: true, memberships: { include: { komunitas: { select: { name: true, verificationStatus: true } } } } }
  });
  return toAuthUser(u as never);
}

async function adegan() {
  const komunitas = await makeKomunitas(prisma, 0);
  await prisma.komunitas.update({ where: { id: komunitas.id }, data: { verificationStatus: 'APPROVED' } });
  const anggotaUser = await makeUser(prisma);
  const anggota = await makeMembership(prisma, anggotaUser.id, komunitas.id, 'ANGGOTA');
  const petugasUser = await makeUser(prisma);
  const petugas = await makeMembership(prisma, petugasUser.id, komunitas.id, 'PETUGAS');
  const item = await makeCatalogItem(prisma, { komunitasId: komunitas.id, currentPrice: 3000 });
  userIds.push(anggotaUser.id, petugasUser.id);
  const petugasAuth = authUser(petugasUser.id, [{ membershipId: petugas.id, komunitasId: komunitas.id, role: 'PETUGAS' }]);
  const body = (lines: { qty: number; uom?: string }[], totalWeightKg: number) =>
    ({
      komunitasId: komunitas.id,
      anggotaMembershipId: anggota.id,
      totalWeightKg,
      lines: lines.map((l) => ({
        catalogItemId: item.id,
        material: 'Bahan uji',
        wasteType: 'PLASTIK',
        qty: l.qty,
        uom: l.uom ?? 'KG',
        unitPrice: 3000
      }))
    }) as never;
  return { komunitas, anggota, anggotaUser, petugas, petugasAuth, body };
}

describe('B-3: berat setoran', () => {
  it('total_harus_sama_dengan_jumlah_baris_tidak_nol_dan_maks_5000_kg', async () => {
    const s = await adegan();
    const tolak = (b: never, pola: RegExp) =>
      assert.rejects(svc.service.create(b, s.petugasAuth), (e: unknown) => e instanceof BadRequestException && pola.test(e.message));
    await tolak(s.body([{ qty: 2 }, { qty: 3 }], 4), /tidak sama dengan jumlah berat/);
    await tolak(s.body([{ qty: 2 }], 2.5), /tidak sama dengan jumlah berat/);
    await tolak(s.body([{ qty: 0 }], 0), /lebih dari 0 kg/);
    await tolak(s.body([{ qty: 5000.01 }], 5000.01), /maksimal 5\.000 kg/);
    await tolak(s.body([{ qty: 4000 }, { qty: 2000 }], 6000), /maksimal 5\.000 kg/);
    // toleransi 0,01 dan batas pas 5000 diterima
    const a = await svc.service.create(s.body([{ qty: 2 }, { qty: 3 }], 5.01), s.petugasAuth);
    trackDeposit(a.id);
    const b = await svc.service.create(s.body([{ qty: 5000 }], 5000), s.petugasAuth);
    trackDeposit(b.id);
    await svc.settle();
    assert.equal(Number(b.totalWeightKg), 5000);
  });

  it('koreksi_dan_lapor_mandiri_memakai_aturan_yang_sama', async () => {
    const s = await adegan();
    const d = await svc.service.create(s.body([{ qty: 2 }], 2), s.petugasAuth);
    trackDeposit(d.id);
    await svc.settle();
    const pengurusUser = await makeUser(prisma);
    userIds.push(pengurusUser.id);
    const pengurus = await makeMembership(prisma, pengurusUser.id, s.komunitas.id, 'PENGURUS');
    const pengurusAuth = authUser(pengurusUser.id, [{ membershipId: pengurus.id, komunitasId: s.komunitas.id, role: 'PENGURUS' }]);
    await assert.rejects(
      svc.service.correctByStaff(
        d.id,
        { totalWeightKg: 9, lines: (s.body([{ qty: 3 }], 9) as { lines: unknown }).lines } as never,
        pengurusAuth
      ),
      (e: unknown) => e instanceof BadRequestException && /tidak sama/.test(e.message)
    );
    await assert.rejects(
      svc.service.correctByStaff(
        d.id,
        { totalWeightKg: 0, lines: (s.body([{ qty: 0 }], 0) as { lines: unknown }).lines } as never,
        pengurusAuth
      ),
      BadRequestException
    );
  });

  it('berat_nol_tidak_mendapat_bonus_keaktifan', async () => {
    const { depositPoints } = await import('../point-rules/point-rules.service');
    const rules = { pointsPerKg: 10, keaktifanPoints: 5 };
    assert.equal(depositPoints(0, rules), 0);
    assert.equal(depositPoints(2, rules), 25);
  });
});

describe('B-7: peringkat anggota dibatasi komunitas pemanggil', () => {
  it('hanya_komunitas_sendiri_asing_403_tanpa_keanggotaan_kosong_admin_semua', async () => {
    const a = await adegan();
    const b = await adegan();
    const rekan = await makeUser(prisma);
    userIds.push(rekan.id);
    await makeMembership(prisma, rekan.id, a.komunitas.id, 'ANGGOTA');
    const authA = await sesi(a.anggotaUser.id);
    const global = await leaderboard.getAnggotaBoard(authA, 'global', undefined, 100);
    const ids = new Set(global.items.map((i) => i.komunitasId));
    assert.deepEqual([...ids], [a.komunitas.id], 'tidak ada anggota komunitas lain');
    assert.equal(global.items.length, 2);
    assert.ok(global.me);
    await assert.rejects(leaderboard.getAnggotaBoard(authA, 'komunitas', b.komunitas.id, 100), ForbiddenException);
    await assert.rejects(leaderboard.getAnggotaBoard(authA, 'global', b.komunitas.id, 100), ForbiddenException);
    const own = await leaderboard.getAnggotaBoard(authA, 'komunitas', a.komunitas.id, 100);
    assert.equal(own.items.length, 2);

    const tanpa = await makeUser(prisma);
    userIds.push(tanpa.id);
    const kosong = await leaderboard.getAnggotaBoard(await sesi(tanpa.id), 'global', undefined, 100);
    assert.equal(kosong.items.length, 0);
    assert.equal(kosong.total, 0);

    const admin = await makeUser(prisma);
    userIds.push(admin.id);
    await prisma.globalRoleAssignment.create({ data: { userId: admin.id, role: 'SUPER_ADMIN' } });
    // DB uji dipakai bersama dan terus bertambah; halaman admin dibatasi 100 baris (MAX_LIMIT) dengan urutan berat lalu nama, jadi
    // anggota uji berbobot 0 bisa jatuh di luar halaman pertama. Maka tiap komunitas uji diambil lewat pencarian nama (unik),
    // dan keluasan lintas komunitas dibuktikan dari total global yang mencakup keduanya.
    const authAdmin = await sesi(admin.id);
    const lihatA = await leaderboard.getAnggotaBoard(authAdmin, 'global', undefined, 100, 1, { search: a.komunitas.name });
    const lihatB = await leaderboard.getAnggotaBoard(authAdmin, 'global', undefined, 100, 1, { search: b.komunitas.name });
    assert.equal(lihatA.items.filter((i) => i.komunitasId === a.komunitas.id).length, 2, 'admin melihat komunitas A');
    assert.equal(lihatB.items.filter((i) => i.komunitasId === b.komunitas.id).length, 1, 'admin melihat komunitas B');
    const semua = await leaderboard.getAnggotaBoard(authAdmin, 'global', undefined, 1);
    assert.ok(semua.total >= 3, 'admin melihat lintas komunitas');
  });
});

describe('B-8: kolom internal komunitas disembunyikan dari non-staf', () => {
  const INTERNAL = [
    'contactPhone',
    'contactMembershipId',
    'documents',
    'verifiedAt',
    'verifiedById',
    'deletedAt',
    'suspendedById',
    'maxPetugas',
    'maxPengurus',
    'withdrawMinAmount',
    'withdrawMaxAmount',
    'anomalyPendingDays',
    'anomalyCorrectionsPerDeposit',
    'anomalyCorrectionsPerRecorder',
    'anomalyPaperDiffTolerance',
    'anomalyOverrideKeys',
    'unusualWeightKg',
    'eventPointsMax',
    'backdateLimitDays',
    'correctionLimitDays',
    'pengurusCorrectionLimitDays',
    'pengurusCanDeleteDeposits',
    'pengurusCanResetPassword',
    'cashSettlementRounding'
  ];

  it('daftar_publik_dan_detail_non_anggota_tanpa_kolom_internal', async () => {
    const a = await adegan();
    const luar = await makeUser(prisma);
    userIds.push(luar.id);
    const list = (await komunitasSvc.list({ publicOnly: true, search: a.komunitas.name } as never)) as { items: Record<string, unknown>[] };
    const row = list.items.find((i) => i.id === a.komunitas.id);
    assert.ok(row, 'komunitas ada di daftar publik');
    for (const k of INTERNAL) assert.equal(k in row, false, `list memuat ${k}`);
    for (const k of ['id', 'name', 'kecamatan', 'memberCount', 'verificationStatus', 'createdAt', 'suspendedAt'])
      assert.ok(k in row, `list kehilangan ${k}`);

    const detail = (await komunitasSvc.findOneForViewer(a.komunitas.id, await sesi(luar.id))) as Record<string, unknown>;
    // contactPhone di detail = nomor narahubung turunan yang memang tampil di profil publik (hanya bila dibuka), bukan kolom mentah.
    for (const k of INTERNAL.filter((x) => x !== 'contactPhone')) assert.equal(k in detail, false, `detail non-anggota memuat ${k}`);
    for (const k of ['id', 'name', 'description', 'photoUrl', 'kecamatan', 'facilities', 'rewardDisplay', 'memberCount'])
      assert.ok(k in detail, `detail kehilangan ${k}`);

    // Anggota komunitas itu tetap mendapat aturan yang dibutuhkan (batas pencairan, sakelar lapor mandiri).
    const detailAnggota = (await komunitasSvc.findOneForViewer(a.komunitas.id, await sesi(a.anggotaUser.id))) as Record<string, unknown>;
    for (const k of ['withdrawMinAmount', 'withdrawMaxAmount', 'selfReportEnabled'])
      assert.ok(k in detailAnggota, `anggota kehilangan ${k}`);
    assert.equal('maxPetugas' in detailAnggota, false);
  });
});
