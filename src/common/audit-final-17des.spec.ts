/**
 * Sisa temuan audit akhir 17 Des 2026 (tanpa database): N-1 surrogate tak berpasangan, N-2 kunci prototipe, N-3 query array/objek,
 * N-4 karakter tak tampak pada nama, N-5 guard staf, N-6 baca komunitas, R1 pembatas OTP, R2 sandi papan ketik, R3 log filter,
 * R4 pipa tidak menelusuri Buffer/berkas, R5 allowlist anggota nonaktif.
 * Jalankan: pnpm test:audit-final
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { BadRequestException, Body, Controller, ForbiddenException, Get, Module, Post, Query, type ArgumentMetadata } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { validateSync } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { KomunitasRole, type AuthUser } from '@green-community/types';
import { toAuthUser, type UserWithRoles } from '../auth/auth-user.mapper';
import { awalanKodeKomunitas } from '../komunitas/komunitas.service';
import { RegisterDto } from '../auth/dto/register.dto';
import { OtpIpLimiter } from '../auth/otp-ip-limiter';
import { HttpExceptionFilter } from './filters/http-exception.filter';
import { isTulisAnggotaNonaktif } from './guards/jwt-auth.guard';
import { KomunitasBacaGuard } from './guards/komunitas-baca.guard';
import { PERLU_STAF, PerluStafGuard, type PerluStafOpsi } from './guards/perlu-staf.guard';
import { pipaGlobal } from './pipa-global';
import { InputAnehPipe, QueryStringPipe } from './query-string.pipe';
import { sandiTerlaluUmum } from './sandi';
import { ulangBilaBentrokUnik } from './retry-unik';
import { CommunityFeedController } from '../community-feed/community-feed.controller';
import { CorrectionRequestsController } from '../correction-requests/correction-requests.controller';
import { EventsController } from '../events/events.controller';
import { KnowledgeHubController } from '../knowledge-hub/knowledge-hub.controller';
import { MarketController } from '../market/market.controller';
import { WasteCatalogController } from '../waste-catalog/waste-catalog.controller';
import { WasteTransactionsController } from '../waste-transactions/waste-transactions.controller';
import { ExchangeRatesController } from '../exchange-rates/exchange-rates.controller';

/** Jalankan pipa global berurutan seperti Nest (QueryStringPipe, InputAnehPipe, ValidationPipe). */
async function lewatiPipa(value: unknown, metadata: ArgumentMetadata): Promise<unknown> {
  let v = value;
  for (const p of pipaGlobal()) v = await p.transform(v, metadata);
  return v;
}
const bodyMeta = (metatype?: unknown): ArgumentMetadata => ({ type: 'body', metatype: metatype as never });
const kode400 = (e: unknown) => e instanceof BadRequestException;

describe('N-1 dan N-2: InputAnehPipe di body, query, param', () => {
  it('surrogate_tunggal_ditolak_400_di_nilai_dan_kunci_dan_tipe_apa_pun', async () => {
    for (const bad of ['\ud800', 'a\udc00b', 'x\ud83d', { name: '\ud800' }, [{ a: ['\udfff'] }], { ['k\ud800']: 1 }]) {
      for (const type of ['body', 'query', 'param'] as const) {
        await assert.rejects(() => lewatiPipa(bad, { type } as ArgumentMetadata), kode400, `${type} ${JSON.stringify(bad)}`);
      }
    }
  });

  it('pasangan_surrogate_sah_dan_teks_biasa_lolos', async () => {
    for (const ok of ['😀', 'Ani 😀', 'José', '山田太郎', 'أحمد', { name: 'Budi 🌱' }]) {
      await assert.doesNotReject(() => lewatiPipa(ok, bodyMeta()));
    }
  });

  it('register_dan_login_tanpa_auth_menolak_surrogate_400_sebelum_ValidationPipe', async () => {
    await assert.rejects(
      () => lewatiPipa({ name: '\ud800', email: 'a@b.test', password: 'Sandi-Kuat-9!' }, bodyMeta(RegisterDto)),
      kode400
    );
    await assert.rejects(() => lewatiPipa({ email: 'a@b.test', password: '\ud800' }, bodyMeta()), kode400);
  });

  it('kunci_constructor_proto_prototype_ditolak_400_secara_rekursif', async () => {
    const bad: unknown[] = [
      { x: { constructor: 1 } },
      { name: { constructor: {} } },
      { constructor: 1 },
      JSON.parse('{"__proto__":{"a":1}}'),
      JSON.parse('{"a":[{"b":{"__proto__":1}}]}'),
      { a: { prototype: 1 } }
    ];
    for (const b of bad) {
      await assert.rejects(() => lewatiPipa(b, bodyMeta(RegisterDto)), kode400, JSON.stringify(b));
      await assert.rejects(() => lewatiPipa(b, bodyMeta()), kode400);
    }
    await assert.doesNotReject(() => lewatiPipa({ constructorName: 'a', prototypes: 1 }, bodyMeta()));
  });
});

describe('N-1 dan N-2 lewat HTTP pada rute anonim (aplikasi Nest sungguhan, pipa produksi)', () => {
  @Controller('auth')
  class AuthStub {
    @Post('login') login(@Body() b: unknown) {
      return { ok: true, b: typeof b };
    }
    @Post('register') register(@Body() b: unknown) {
      return { ok: true, b: typeof b };
    }
  }
  @Controller('q')
  class QStub {
    @Get('a') a(@Query('from') from: string | undefined, @Query('limit') limit?: string) {
      return { from, limit };
    }
    @Get('b') b(@Query() q: { from?: string }) {
      return { q };
    }
  }
  @Module({ controllers: [AuthStub, QStub] })
  class TestModule {}

  let app: Awaited<ReturnType<typeof NestFactory.create>>;
  let base: string;
  before(async () => {
    app = await NestFactory.create(TestModule, { logger: false });
    app.useGlobalPipes(...pipaGlobal());
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
  });
  after(async () => {
    await app.close();
  });
  const post = (path: string, raw: string) =>
    fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw });

  it('login_dan_register_surrogate_dan_constructor_400', async () => {
    for (const path of ['/auth/login', '/auth/register']) {
      for (const raw of [
        '{"email":"a@b.test","password":"\\ud800"}',
        '{"name":"\\ud800"}',
        '{"x":{"constructor":1}}',
        '{"name":{"constructor":{}}}',
        '{"__proto__":{"a":1}}'
      ]) {
        assert.equal((await post(path, raw)).status, 400, `${path} ${raw}`);
      }
      assert.equal((await post(path, '{"email":"a@b.test","password":"ok 😀"}')).status, 201, `${path} sah`);
    }
  });

  it('N-3_query_array_dan_objek_pada_string_atau_undefined_400', async () => {
    for (const qs of ['from[]=a', 'from=a&from=b', 'from[x]=1', 'limit=1&limit=2', 'limit[a]=1']) {
      assert.equal((await fetch(`${base}/q/a?${qs}`)).status, 400, qs);
    }
    assert.equal((await fetch(`${base}/q/a?from=2026-01-01&limit=5`)).status, 200);
    assert.equal((await fetch(`${base}/q/a`)).status, 200);
    // @Query() bertipe antarmuka TS (metatype Object): nilai array/objek ditolak juga.
    assert.equal((await fetch(`${base}/q/b?from=a&from=b`)).status, 400);
    assert.equal((await fetch(`${base}/q/b?from[x]=1`)).status, 400);
    assert.equal((await fetch(`${base}/q/b?from=a`)).status, 200);
  });
});

describe('N-3: QueryStringPipe', () => {
  const pipe = new QueryStringPipe();
  it('named_bertipe_string_object_undefined_number_menolak_non_teks', () => {
    for (const metatype of [String, Object, undefined, Number, Boolean]) {
      const meta = { type: 'query', data: 'x', metatype } as ArgumentMetadata;
      assert.equal(pipe.transform('a', meta), 'a');
      assert.equal(pipe.transform(undefined, meta), undefined);
      for (const v of [['a'], { a: 'b' }, ['a', 'b']]) assert.throws(() => pipe.transform(v, meta), BadRequestException);
    }
  });
  it('metatype_Array_dan_kelas_DTO_dilewatkan', () => {
    class QDto {}
    assert.deepEqual(pipe.transform(['a', 'b'], { type: 'query', data: 'ids', metatype: Array } as ArgumentMetadata), ['a', 'b']);
    assert.deepEqual(pipe.transform({ a: ['1'] }, { type: 'query', metatype: QDto } as ArgumentMetadata), { a: ['1'] });
    assert.deepEqual(pipe.transform({ a: ['1'] }, { type: 'body', data: 'x', metatype: String } as ArgumentMetadata), { a: ['1'] });
  });
  it('rute_yang_disebut_audit_memakai_query_bernama_string_atau_undefined_sehingga_tercakup', () => {
    // Pola `@Query('x') x: string | undefined` tampil sebagai metatype Object: tercakup oleh pipa ini (diuji di atas).
    const meta = { type: 'query', data: 'komunitasId', metatype: Object } as ArgumentMetadata;
    assert.throws(() => pipe.transform(['k1', 'k2'], meta), BadRequestException);
  });
});

describe('R4: InputAnehPipe tidak menelusuri Buffer, aliran, atau berkas multer', () => {
  const pipe = new InputAnehPipe();
  it('buffer_10MB_dan_berkas_multer_dilewati_cepat', () => {
    const buffer = Buffer.alloc(10 * 1024 * 1024, 1);
    const multer = { fieldname: 'file', originalname: 'a.jpg', mimetype: 'image/jpeg', size: buffer.length, buffer };
    const t0 = performance.now();
    pipe.transform(buffer, { type: 'body' });
    pipe.transform(multer, { type: 'body' });
    pipe.transform({ file: multer, caption: 'x' }, { type: 'body' });
    pipe.transform(new Uint8Array(buffer), { type: 'body' });
    const ms = performance.now() - t0;
    assert.ok(ms < 200, `4 lintasan 10 MB harus < 200 ms, dapat ${ms.toFixed(1)} ms`);
  });
  it('teks_di_samping_berkas_tetap_diperiksa', () => {
    const multer = { fieldname: 'file', buffer: Buffer.alloc(8) };
    assert.throws(() => pipe.transform({ file: multer, caption: 'a\u0000b' }, { type: 'body' }), BadRequestException);
    assert.throws(() => pipe.transform({ file: multer, caption: '\ud800' }, { type: 'body' }), BadRequestException);
  });
  it('param_custom_dilewati', () => {
    assert.doesNotThrow(() => pipe.transform('\ud800', { type: 'custom' }));
  });
});

describe('N-4: karakter tak tampak pada nama', () => {
  const galat = (name: string) =>
    validateSync(plainToInstance(RegisterDto, { name, email: 'a@b.test', password: 'Sandi-Kuat-9!' })).filter((e) => e.property === 'name');
  const TAK_TAMPAK = [
    '\u200E',
    '\u200F',
    '\u061C',
    '\u2060',
    '\u2061',
    '\u2062',
    '\u2063',
    '\u2064',
    '\u00AD',
    '\u180E',
    '\u3164',
    '\u2800',
    '\u034F',
    '\uFE00',
    '\uFE01',
    '\u115F',
    '\u1160',
    '\uFFA0',
    '\u{E0000}',
    '\u{E0041}',
    '\u{E007F}',
    '\u{E0100}',
    '\u200B',
    '\uFEFF',
    '\u202E'
  ];
  it('ditolak_di_tengah_awal_dan_akhir_nama', () => {
    for (const c of TAK_TAMPAK) {
      // String.trim() sudah membuang U+FEFF di pinggir (Trim()), jadi hanya posisi tengah yang berarti untuknya.
      for (const nama of c === '\uFEFF' ? [`Budi${c}Santoso`] : [`Budi${c}Santoso`, `${c}Budi`, `Budi${c}`]) {
        assert.ok(galat(nama).length > 0, `U+${c.codePointAt(0)!.toString(16).toUpperCase()} dalam "${nama.length}"`);
      }
    }
  });
  it('nama_sah_tetap_lolos', () => {
    for (const nama of ['José Müller', 'Zoë Ångström', 'أحمد علي', '山田 太郎', 'さくら', 'Ani 😀', 'Rumah ❤️ Pilah', 'Siti Nur-Aini']) {
      assert.equal(galat(nama).length, 0, nama);
    }
  });
  it('FE0F_hanya_sah_menempel_pada_emoji', () => {
    for (const nama of ['\uFE0F', ' \uFE0F\uFE0F ', '\uFE0E', 'Budi\uFE0FSantoso', 'A\uFE0F'])
      assert.ok(galat(nama).length > 0, JSON.stringify(nama));
    for (const nama of ['❤️', 'Ani ❤️', '☺️ Rumah', '1️⃣ Satu']) assert.equal(galat(nama).length, 0, nama);
  });
});

describe('R2: sandi papan ketik hanya bila seluruh sandi potongan baris (>= 6)', () => {
  it('false_positive_awalan_tidak_lagi_ditolak', () => {
    for (const s of ['Qwerty-Kuat-2026!', 'Qwerty!Hijau8', 'qwertyHijau', 'Asdfgh-Mawar-77', 'Zxcvbn_Sungai_5'])
      assert.equal(sandiTerlaluUmum(s), false, s);
  });
  it('potongan_baris_utuh_tetap_ditolak', () => {
    for (const s of [
      'qwertyui',
      'QWERTYUIOP',
      'asdfghjk',
      'asdfghjkl99',
      'zxcvbnm123',
      '1q2w3e4r',
      '1qaz2wsx',
      'ertyuiop',
      'wertyuio!!',
      'sdfghjkl1'
    ]) {
      assert.equal(sandiTerlaluUmum(s), true, s);
    }
  });
  it('aturan_lain_tidak_berubah', () => {
    for (const s of ['Password1', 'Admin2026', 'aaaaaaaa', '12345678', 'abababab', 'Qwerty123']) assert.equal(sandiTerlaluUmum(s), true, s);
  });
});

describe('R1: OtpIpLimiter batas keras dan pangkas berkala', () => {
  it('jumlah_kunci_tidak_melebihi_batas_dan_tertua_dibuang', () => {
    const l = new OtpIpLimiter(3, 100);
    for (let i = 0; i < 1000; i += 1) l.catatGagal(`k${i}`, 1000 + i);
    assert.equal(l.jumlahKunci, 100);
    assert.equal(l.terkunci('k0', 2000), false); // sudah dibuang
    for (let i = 0; i < 3; i += 1) l.catatGagal('k999', 2000 + i);
    assert.equal(l.terkunci('k999', 2100), true); // kunci terbaru tetap tercatat
  });
  it('kunci_kedaluwarsa_dipangkas_berkala_tanpa_dibaca_satu_per_satu', () => {
    const l = new OtpIpLimiter(3, 10_000);
    for (let i = 0; i < 500; i += 1) l.catatGagal(`k${i}`, 1000);
    assert.equal(l.jumlahKunci, 500);
    const jam = 60 * 60 * 1000;
    l.terkunci('lain', 1000 + jam + 6 * 60 * 1000); // memicu pangkas: semua kunci lama kedaluwarsa
    assert.equal(l.jumlahKunci, 0);
  });
  it('perilaku_batas_per_jendela_tidak_berubah', () => {
    const l = new OtpIpLimiter(2);
    l.catatGagal('a', 0);
    assert.equal(l.terkunci('a', 1), false);
    l.catatGagal('a', 2);
    assert.equal(l.terkunci('a', 3), true);
    assert.equal(l.terkunci('a', 60 * 60 * 1000 + 10), false);
    l.reset('a');
  });
});

describe('R3: filter mencatat warn untuk galat input database tanpa body atau data pribadi', () => {
  it('log_warn_memuat_kode_metode_rute_saja', () => {
    const filter = new HttpExceptionFilter();
    const logs: string[] = [];
    (filter as unknown as { logger: { warn: (m: string) => void; error: (m: unknown) => void } }).logger = {
      warn: (m) => logs.push(m),
      error: () => logs.push('ERROR')
    };
    let status = 0;
    const res = { status: (s: number) => ((status = s), { json: () => undefined }), getHeader: () => undefined };
    const req = {
      method: 'POST',
      route: { path: '/api/komunitas/:id/x' },
      originalUrl: '/api/komunitas/abc?email=rahasia@x.test',
      body: { email: 'rahasia@x.test' }
    };
    const host = { switchToHttp: () => ({ getResponse: () => res, getRequest: () => req }) };
    const err = Object.assign(new Error('Invalid value rahasia@x.test'), { name: 'PrismaClientKnownRequestError', code: 'P2000' });
    filter.catch(err, host as never);
    assert.equal(status, 400);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /P2000/);
    assert.match(logs[0], /POST/);
    assert.match(logs[0], /\/api\/komunitas\/:id\/x/);
    assert.ok(!logs[0].includes('rahasia'));
  });
});

const aktif = { membershipId: 'mA', komunitasId: 'kA', komunitasName: 'A', role: KomunitasRole.ANGGOTA, memberCode: 'A-1' };
const nonaktif = {
  membershipId: 'mN',
  komunitasId: 'kN',
  komunitasName: 'N',
  role: KomunitasRole.ANGGOTA,
  memberCode: 'N-1',
  deactivatedAt: '2026-12-01T00:00:00.000Z',
  deactivatedReason: 'Pindah'
};
const user = (
  memberships: AuthUser['memberships'],
  inactive: AuthUser['inactiveMemberships'],
  globalRole: AuthUser['globalRole'] = null
): AuthUser => ({
  id: 'u1',
  email: 'u@x.test',
  name: 'U',
  avatarUrl: null,
  globalRole,
  memberships,
  inactiveMemberships: inactive
});

describe('R5: guard nonaktif memakai allowlist', () => {
  const nonaktifTotal = user([], [nonaktif]);
  const tulis = (u: AuthUser, method: string, originalUrl: string, extra: Record<string, unknown> = {}) =>
    isTulisAnggotaNonaktif(u, { method, originalUrl, ...extra });

  it('semua_tulis_di_luar_allowlist_ditolak_termasuk_rute_baru_sembarang', () => {
    for (const [m, p] of [
      ['POST', '/api/savings/withdrawals'],
      ['PUT', '/api/komunitas/kX/exchange-rates/2026-12'],
      ['PATCH', '/api/komunitas/kX'],
      ['DELETE', '/api/community-feed/posts/p1'],
      ['POST', '/api/rute-baru-yang-belum-ada'],
      ['POST', '/api/qr/scan'],
      ['POST', '/api/users'],
      ['POST', '/api/media/upload/lain'],
      ['POST', '/api/komunitas/kX/members'],
      ['POST', '/api/Notifikasi/x']
    ]) {
      assert.equal(tulis(nonaktifTotal, m, p), true, `${m} ${p}`);
    }
  });
  it('allowlist_akun_pribadi_dan_jalan_keluar_tetap_boleh', () => {
    for (const [m, p] of [
      ['POST', '/api/auth/logout'],
      ['POST', '/api/auth/refresh'],
      ['PATCH', '/api/auth/change-password'],
      ['PATCH', '/api/auth/me'],
      ['POST', '/api/auth/mfa/enroll/start'],
      ['DELETE', '/api/auth/sessions/s1'],
      ['POST', '/api/media/upload'],
      ['PATCH', '/api/notifications/n1/read'],
      ['PATCH', '/api/notifications/read-all'],
      ['POST', '/api/komunitas/invitations/i1/respond'],
      ['POST', '/api/komunitas/kLain/join-requests'],
      ['DELETE', '/api/komunitas/kLain/join-requests/mine'],
      ['POST', '/api/komunitas/register'],
      ['POST', '/api/komunitas/resubmit'],
      ['POST', '/api/KOMUNITAS/register/k9/upload-photo/']
    ]) {
      assert.equal(tulis(nonaktifTotal, m, p), false, `${m} ${p}`);
    }
  });
  it('komunitas_yang_menonaktifkan_tetap_ditolak_dan_baca_selalu_boleh', () => {
    assert.equal(tulis(nonaktifTotal, 'POST', '/api/komunitas/kN/join-requests', { params: { komunitasId: 'kN' } }), true);
    assert.equal(tulis(nonaktifTotal, 'GET', '/api/savings/withdrawals'), false);
  });
  it('pengguna_tanpa_keanggotaan_aktif_ataupun_nonaktif_tidak_terkena_aturan', () => {
    const baru = user([], []);
    assert.equal(tulis(baru, 'POST', '/api/rute-apa-saja'), false);
    assert.equal(tulis(user([aktif], [nonaktif]), 'POST', '/api/rute-apa-saja'), false);
    assert.equal(tulis(user([], [nonaktif], 'SUPER_ADMIN' as never), 'POST', '/api/rute-apa-saja'), false);
  });
});

describe('N-5: @PerluStaf terpasang pada rute staf', () => {
  const opsi = (ctl: object, method: string) =>
    Reflect.getMetadata(PERLU_STAF, (ctl as Record<string, object>)[method]) as PerluStafOpsi | undefined;
  const proto = (c: { prototype: object }) => c.prototype;
  const daftar: [string, object, string, string[]][] = [
    ['POST /waste-catalog/import', proto(WasteCatalogController), 'importCsv', []],
    ['POST /knowledge-hub/articles', proto(KnowledgeHubController), 'create', ['PENGURUS']],
    ['PATCH /knowledge-hub/articles/bulk-status', proto(KnowledgeHubController), 'bulkStatus', []],
    ['PATCH articles/:id/status', proto(KnowledgeHubController), 'setStatus', ['PENGURUS']],
    ['PATCH articles/:id/publish', proto(KnowledgeHubController), 'publish', ['PENGURUS']],
    ['POST posts/:id/hide', proto(CommunityFeedController), 'hidePost', ['PENGURUS']],
    ['POST comments/:id/hide', proto(CommunityFeedController), 'hideComment', ['PENGURUS']],
    ['POST /waste-transactions/bulk-status', proto(WasteTransactionsController), 'bulkStatus', ['PETUGAS', 'PENGURUS']],
    ['PATCH :id/status', proto(WasteTransactionsController), 'updateStatus', ['PETUGAS', 'PENGURUS']],
    ['PATCH :id/cash-paid', proto(WasteTransactionsController), 'setCashPaid', ['PETUGAS', 'PENGURUS']],
    ['PATCH :id/correct', proto(WasteTransactionsController), 'correct', ['PETUGAS', 'PENGURUS']],
    ['POST :id/correct/preview', proto(WasteTransactionsController), 'previewCorrection', ['PETUGAS', 'PENGURUS']],
    ['POST correction-requests/:id/reject', proto(CorrectionRequestsController), 'reject', ['PENGURUS']],
    ['POST correction-requests/:id/approve', proto(CorrectionRequestsController), 'approve', ['PENGURUS']],
    ['POST /events/:id/cancel', proto(EventsController), 'cancel', ['PENGURUS']],
    ['PATCH qualification', proto(EventsController), 'setParticipantQualification', ['PENGURUS']],
    ['POST market manage/orders', proto(MarketController), 'createDirectOrder', ['PENGURUS']]
  ];
  it('metadata_terpasang_dengan_peran_yang_tepat', () => {
    for (const [nama, ctl, method, roles] of daftar) {
      const o = opsi(ctl, method);
      assert.ok(o, `${nama}: @PerluStaf hilang`);
      assert.deepEqual(o.roles, roles, nama);
    }
  });
  it('guard_menolak_anggota_403_dan_menerima_staf_dan_admin', () => {
    const guard = new PerluStafGuard({ getAllAndOverride: () => opsi(proto(WasteTransactionsController), 'updateStatus') } as never);
    const ctx = (u: AuthUser) =>
      ({ getHandler: () => null, getClass: () => null, switchToHttp: () => ({ getRequest: () => ({ user: u }) }) }) as never;
    const peran = (role: KomunitasRole) => user([{ ...aktif, role }], []);
    assert.throws(() => guard.canActivate(ctx(peran(KomunitasRole.ANGGOTA))), ForbiddenException);
    assert.equal(guard.canActivate(ctx(peran(KomunitasRole.PETUGAS))), true);
    assert.equal(guard.canActivate(ctx(peran(KomunitasRole.PENGURUS))), true);
    assert.equal(guard.canActivate(ctx(user([], [], 'REGIONAL_ADMIN' as never))), true);
  });
  it('PATCH_market_orders_status_campuran_sengaja_tidak_dipasangi', () => {
    assert.equal(opsi(proto(MarketController), 'changeStatus'), undefined);
  });
});

describe('N-6: KomunitasBacaGuard', () => {
  const guard = new KomunitasBacaGuard({} as never);
  const ctx = (u: AuthUser, komunitasId: string) =>
    ({ switchToHttp: () => ({ getRequest: () => ({ user: u, params: { komunitasId } }) }) }) as never;
  it('anggota_aktif_nonaktif_dan_staf_boleh_orang_lain_403', async () => {
    assert.equal(await guard.canActivate(ctx(user([aktif], []), 'kA')), true);
    assert.equal(await guard.canActivate(ctx(user([], [nonaktif]), 'kN')), true);
    assert.equal(await guard.canActivate(ctx(user([{ ...aktif, role: KomunitasRole.PENGURUS }], []), 'kA')), true);
    await assert.rejects(() => guard.canActivate(ctx(user([aktif], []), 'kLain')), ForbiddenException);
    await assert.rejects(() => guard.canActivate(ctx(user([], []), 'kA')), ForbiddenException);
  });
  it('terpasang_pada_GET_exchange_rates_list', () => {
    const guards = (Reflect.getMetadata('__guards__', ExchangeRatesController.prototype.list) ?? []) as unknown[];
    assert.ok(guards.includes(KomunitasBacaGuard));
  });
});

describe('N-7: ulangBilaBentrokUnik', () => {
  it('mengulang_P2002_dan_P2034_lalu_berhasil_tetapi_galat_lain_langsung_dilempar', async () => {
    let n = 0;
    const hasil = await ulangBilaBentrokUnik(async () => {
      n += 1;
      if (n < 3) throw Object.assign(new Error('x'), { code: n === 1 ? 'P2002' : 'P2034' });
      return 'ok';
    });
    assert.equal(hasil, 'ok');
    assert.equal(n, 3);
    let m = 0;
    await assert.rejects(() =>
      ulangBilaBentrokUnik(async () => ((m += 1), Promise.reject(Object.assign(new Error('y'), { code: 'P2003' }))))
    );
    assert.equal(m, 1);
    let k = 0;
    await assert.rejects(() =>
      ulangBilaBentrokUnik(async () => ((k += 1), Promise.reject(Object.assign(new Error('z'), { code: 'P2002' }))), 3)
    );
    assert.equal(k, 3);
  });
});

describe('Prioritas maestro: nonaktif = tidak ada baris ACTIVE di komunitas itu', () => {
  const row = (id: string, komunitasId: string, role: 'ANGGOTA' | 'PETUGAS' | 'PENGURUS', status: 'ACTIVE' | 'INACTIVE') => ({
    id,
    komunitasId,
    role,
    status,
    memberCode: null,
    deactivatedAt: status === 'INACTIVE' ? new Date() : null,
    deactivatedReason: null,
    komunitas: { name: komunitasId, verificationStatus: 'APPROVED' }
  });
  const dari = (memberships: UserWithRoles['memberships']) =>
    toAuthUser({ id: 'u', email: 'u@x.test', name: 'U', avatarUrl: null, globalRoles: [], memberships });
  const tulisSelfReport = (u: AuthUser) =>
    isTulisAnggotaNonaktif(u, { method: 'POST', originalUrl: '/api/waste-transactions/self-report', body: { komunitasId: 'k1' } });

  it('turun_peran_Petugas_ke_Anggota_tidak_membuat_anggota_nonaktif', () => {
    const u = dari([row('a', 'k1', 'ANGGOTA', 'ACTIVE'), row('p', 'k1', 'PETUGAS', 'INACTIVE')]);
    assert.deepEqual(u.inactiveMemberships, []);
    assert.equal(u.memberships.length, 1);
    assert.equal(tulisSelfReport(u), false);
  });
  it('Pengurus_diturunkan_ke_Anggota_tetap_bisa_tulis', () => {
    const u = dari([row('a', 'k1', 'ANGGOTA', 'ACTIVE'), row('p', 'k1', 'PETUGAS', 'INACTIVE'), row('g', 'k1', 'PENGURUS', 'INACTIVE')]);
    assert.deepEqual(u.inactiveMemberships, []);
    assert.equal(tulisSelfReport(u), false);
  });
  it('nonaktif_sungguhan_tetap_ditolak_dan_komunitas_lain_tidak_terpengaruh', () => {
    const u = dari([row('a', 'k1', 'ANGGOTA', 'INACTIVE'), row('b', 'k2', 'ANGGOTA', 'ACTIVE'), row('p', 'k2', 'PETUGAS', 'INACTIVE')]);
    assert.deepEqual(
      u.inactiveMemberships?.map((m) => m.komunitasId),
      ['k1']
    );
    assert.equal(tulisSelfReport(u), true);
    assert.equal(isTulisAnggotaNonaktif(u, { method: 'POST', originalUrl: '/api/x', params: { komunitasId: 'k2' } }), false);
    assert.equal(tulisSelfReport(dari([row('a', 'k1', 'ANGGOTA', 'INACTIVE')])), true);
  });
});

describe('memberCode: awalan slug panjang unik per komunitas', () => {
  it('slug_pendek_utuh_slug_panjang_dengan_hash_slug_lengkap', () => {
    assert.equal(awalanKodeKomunitas('amerta'), 'AMERTA');
    assert.equal(awalanKodeKomunitas('abcdefghijkl'), 'ABCDEFGHIJKL');
    const a = awalanKodeKomunitas('audit5b-bank-sampah');
    const b = awalanKodeKomunitas('audit5b-bank-sampah-dua');
    assert.notEqual(a, b);
    assert.ok(a.startsWith('AUDIT5B-') && b.startsWith('AUDIT5B-'));
    assert.equal(a.length, 12);
    assert.equal(awalanKodeKomunitas('audit5b-bank-sampah'), a);
  });
});
