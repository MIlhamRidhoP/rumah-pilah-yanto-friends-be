/**
 * Audit 17 Des 2026 (sisi BE), bagian tanpa database: K1 URL media feed, K2 batas panjang + 413, K3 tanda kurung pada nama,
 * K5 kebijakan sandi baru, M3 tidak ada, guard anggota nonaktif (M1/S5), pemetaan akun nonaktif di AuthUser, L15 pelacak login.
 * Jalankan: pnpm test:audit-17des
 */
import 'reflect-metadata';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException, PayloadTooLargeException, ValidationPipe } from '@nestjs/common';
import { GlobalRole, KomunitasRole, type AuthUser } from '@green-community/types';
import { LoginDto } from '../auth/dto/login.dto';
import { RegisterDto } from '../auth/dto/register.dto';
import { ChangePasswordDto } from '../auth/dto/change-password.dto';
import { ResetPasswordDto } from '../auth/dto/reset-password.dto';
import { UpdateProfileDto } from '../auth/dto/update-profile.dto';
import { ResetUserPasswordDto } from '../users/dto/reset-user-password.dto';
import { CreateAdminUserDto } from '../users/dto/create-admin-user.dto';
import { AddMemberDto } from '../komunitas/dto/add-member.dto';
import { CreateCommentDto } from '../community-feed/dto/create-comment.dto';
import { CreatePostDto } from '../community-feed/dto/create-post.dto';
import { CreateRewardDto } from '../rewards/dto/create-reward.dto';
import { CreateEventDto } from '../events/dto/create-event.dto';
import { CreateProductDto } from '../market/dto/product.dto';
import { UpdatePriceDto } from '../waste-catalog/dto/update-price.dto';
import { toAuthUser } from '../auth/auth-user.mapper';
import { trackerLoginAkun } from '../auth/auth-throttle';
import { HttpExceptionFilter } from './filters/http-exception.filter';
import { isNonaktifTotal, isTulisAnggotaNonaktif, normalisasiPathRute } from './guards/jwt-auth.guard';
import { QueryStringPipe } from './query-string.pipe';
import { parseTrustProxy } from '../auth/auth-throttle';
import { MediaController } from '../media/media.controller';
import { buatSandiSementara, sandiBaruValid } from './sandi';
import { validationExceptionFactory } from './validation-messages';
import { isOwnFeedMediaUrlWith } from '../media/media.service';

const pipe = new ValidationPipe({ whitelist: true, transform: true, exceptionFactory: validationExceptionFactory });

async function galat(metatype: new () => object, value: object): Promise<string | null> {
  try {
    await pipe.transform(value, { type: 'body', metatype });
  } catch (err) {
    assert.ok(err instanceof BadRequestException);
    const body = err.getResponse() as { message: string[] | string };
    return (Array.isArray(body.message) ? body.message : [body.message]).join(' | ');
  }
  return null;
}

const base = { name: 'Budi Santoso', email: 'budi@example.test' };

describe('K5: kebijakan sandi baru (min 8, maks 128, bukan sandi umum)', () => {
  it('sandi_lemah_ditolak_di_semua_jalur_sandi_baru', async () => {
    for (const lemah of [
      '123456',
      '1234567',
      '12345678',
      'password',
      'PASSWORD',
      'qwerty123',
      '11111111',
      'rumahpilah',
      'RumahPilah',
      '12345678901234'
    ]) {
      assert.match((await galat(RegisterDto, { ...base, password: lemah })) ?? '', /Kata sandi/, `register menolak ${lemah}`);
      assert.ok(await galat(ResetPasswordDto, { resetToken: 't', newPassword: lemah }), `reset menolak ${lemah}`);
      assert.ok(await galat(ChangePasswordDto, { currentPassword: 'x', newPassword: lemah }), `ganti menolak ${lemah}`);
      assert.ok(await galat(ResetUserPasswordDto, { password: lemah }), `admin set menolak ${lemah}`);
      assert.ok(await galat(CreateAdminUserDto, { ...base, password: lemah, globalRole: 'REGIONAL_ADMIN' }), `admin buat menolak ${lemah}`);
      assert.ok(await galat(AddMemberDto, { ...base, role: 'ANGGOTA', password: lemah }), `tambah anggota menolak ${lemah}`);
    }
  });

  it('sandi_wajar_diterima_dan_batas_atas_128', async () => {
    assert.equal(await galat(RegisterDto, { ...base, password: 'Sampah#Bandung9' }), null);
    assert.equal(await galat(RegisterDto, { ...base, password: 'a1b2c3d4' }), null, '8 karakter pas');
    assert.equal(await galat(RegisterDto, { ...base, password: 'Ab3dEf7h'.repeat(16) }), null, '128 karakter pas');
    assert.match((await galat(RegisterDto, { ...base, password: 'Ab3dEf7h'.repeat(16) + 'z' })) ?? '', /maksimal 128/);
    assert.match((await galat(RegisterDto, { ...base, password: 'x9y8' })) ?? '', /minimal 8/);
  });

  it('sandi_sementara_buatan_sistem_selalu_memenuhi_aturan', () => {
    for (let i = 0; i < 300; i += 1) assert.ok(sandiBaruValid(buatSandiSementara()));
  });

  it('login_tidak_memaksa_sandi_lama_tetapi_membatasi_panjang_128', async () => {
    assert.equal(await galat(LoginDto, { email: 'a@b.co', password: '123456' }), null, 'akun lama bersandi 123456 masih bisa login');
    assert.ok(await galat(LoginDto, { email: 'a@b.co', password: 'x'.repeat(129) }), 'sandi 129 karakter ditolak 400, bukan 500');
  });
});

describe('K3: tolak < dan > pada nama', () => {
  it('nama_profil_komunitas_produk_hadiah_event', async () => {
    assert.match((await galat(UpdateProfileDto, { name: '<img src=x onerror=1>' })) ?? '', /tidak boleh memuat karakter/);
    assert.equal(await galat(UpdateProfileDto, { name: "Budi O'Brien-Santoso" }), null);
    const TOLAK = /tidak boleh memuat karakter/;
    assert.match((await galat(RegisterDto, { name: 'a<b', email: 'a@b.co', password: 'Sampah#Bandung9' })) ?? '', TOLAK);
    assert.match((await galat(CreateRewardDto, { name: 'Voucher >', pointsCost: 10, stock: 1 } as never)) ?? '', TOLAK);
    assert.match(
      (await galat(CreateEventDto, {
        title: '<script>x</script>',
        description: 'd',
        startsAt: new Date(Date.now() + 1e8).toISOString()
      })) ?? '',
      TOLAK
    );
    assert.match((await galat(CreateProductDto, { name: '<b>Produk</b>', unit: 'kg', price: 1000 } as never)) ?? '', TOLAK);
    assert.doesNotMatch((await galat(CreateProductDto, { name: 'Kardus bersih', unit: 'kg', price: 1000 } as never)) ?? '', TOLAK);
  });
});

describe('K2/K1: batas panjang, jumlah dan keaslian media post feed', () => {
  it('content_post_dan_komentar_dibatasi_dan_media_maks_4', async () => {
    assert.match((await galat(CreatePostDto, { komunitasId: 'k', content: 'x'.repeat(5001) })) ?? '', /5000/);
    assert.equal(await galat(CreatePostDto, { komunitasId: 'k', content: 'x'.repeat(5000) }), null);
    assert.match((await galat(CreateCommentDto, { content: 'x'.repeat(1001) })) ?? '', /1000/);
    assert.equal(await galat(CreateCommentDto, { content: 'x'.repeat(1000) }), null);
    assert.match(
      (await galat(CreatePostDto, { komunitasId: 'k', content: 'a', mediaUrls: ['a', 'b', 'c', 'd', 'e'] })) ?? '',
      /Maksimal 4/
    );
  });

  const cfg = { get: (k: string) => ({ APP_PUBLIC_URL: 'http://localhost:3333', API_PORT: '3333' })[k] };
  const ok = 'http://localhost:3333/uploads/feed/komunitas1/2026-12-17/1765-abc123-foto.jpg';

  it('hanya_url_media_feed_milik_sistem_yang_lolos', () => {
    assert.equal(isOwnFeedMediaUrlWith(cfg, ok), true);
    for (const buruk of [
      'javascript:alert(1)',
      'http://evil.test/x.png',
      'http://localhost:3333/uploads/avatars/u1/1-a-b.png',
      'http://localhost:3333/uploads/feed/../avatars/u/x.png',
      'http://localhost:3333/uploads/feed/k1/2026-12-17/x.html',
      'http://localhost:3333/uploads/feed/k1/2026-12-17/x.svg',
      'http://localhost:3333/uploads/feed/k1/2026-12-17/x.png?x=1',
      'http://localhost:3333/uploads/feed/k1/x.png',
      'http://localhost:3333.evil.test/uploads/feed/k1/2026-12-17/x.png',
      12345,
      null
    ]) {
      assert.equal(isOwnFeedMediaUrlWith(cfg, buruk), false, String(buruk));
    }
  });
});

describe('K8: unggah media dibatasi per pengguna', () => {
  it('rute_upload_dipasangi_throttler_30_per_menit_setelah_jwt', async () => {
    const { MediaController } = await import('../media/media.controller');
    const { ThrottlerGuard } = await import('@nestjs/throttler');
    const { JwtAuthGuard } = await import('./guards/jwt-auth.guard');
    const guards = (Reflect.getMetadata('__guards__', MediaController) ?? []) as unknown[];
    assert.deepEqual(guards, [JwtAuthGuard, ThrottlerGuard], 'JwtAuthGuard dulu supaya pelacak = id pengguna');
    const handler = MediaController.prototype.upload;
    assert.equal(Reflect.getMetadata('THROTTLER:LIMITdefault', handler), 30);
    assert.equal(Reflect.getMetadata('THROTTLER:TTLdefault', handler), 60_000);
  });
});

describe('K2: body terlalu besar menjadi 413, bukan 500', () => {
  function jalankan(exception: unknown) {
    let status = 0;
    let body: { success?: boolean; message?: string } = {};
    const res = {
      getHeader: () => undefined,
      status(s: number) {
        status = s;
        return { json: (b: typeof body) => (body = b) };
      }
    };
    new HttpExceptionFilter().catch(exception, { switchToHttp: () => ({ getResponse: () => res }) } as never);
    return { status, body };
  }

  it('galat_body_parser_entity_too_large_413_dan_parse_failed_400', () => {
    const besar = Object.assign(new Error('request entity too large'), { type: 'entity.too.large', status: 413, statusCode: 413 });
    assert.equal(jalankan(besar).status, 413);
    assert.match(jalankan(besar).body.message ?? '', /terlalu besar/);
    const rusak = Object.assign(new SyntaxError('Unexpected token'), { type: 'entity.parse.failed', status: 400, statusCode: 400 });
    assert.equal(jalankan(rusak).status, 400);
  });

  it('galat_lain_tetap_500_dan_httpexception_tidak_berubah', () => {
    assert.equal(jalankan(new Error('boom')).status, 500);
    assert.equal(jalankan(new PayloadTooLargeException('x')).status, 413);
    assert.equal(jalankan(Object.assign(new Error('x'), { status: 413 })).status, 500, 'tanpa type entity.* tidak dianggap galat parser');
  });
});

describe('M6/M11: harga harus lebih dari nol', () => {
  it('harga_katalog_0_ditolak_dan_produk_negatif_ditolak', async () => {
    assert.match((await galat(UpdatePriceDto, { price: 0 })) ?? '', /lebih dari Rp 0/);
    assert.equal(await galat(UpdatePriceDto, { price: 1500 }), null);
    assert.match(
      (await galat(CreateProductDto, { name: 'Produk', unit: 'kg', price: 0, category: 'LAINNYA' } as never)) ?? '',
      /lebih dari Rp 0/
    );
    assert.ok(await galat(CreateProductDto, { name: 'Produk', unit: 'kg', price: -5, category: 'LAINNYA' } as never));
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

describe('M1/S5: anggota nonaktif membaca saja', () => {
  it('toAuthUser_memisahkan_aktif_dan_nonaktif_dan_arti_memberships_tidak_berubah', () => {
    const komunitas = { name: 'K', verificationStatus: 'APPROVED' };
    const out = toAuthUser({
      id: 'u',
      email: 'e',
      name: 'n',
      avatarUrl: null,
      globalRoles: [],
      memberships: [
        { id: 'm1', komunitasId: 'k1', role: 'ANGGOTA', memberCode: 'C1', status: 'ACTIVE', komunitas },
        {
          id: 'm2',
          komunitasId: 'k2',
          role: 'ANGGOTA',
          memberCode: 'C2',
          status: 'INACTIVE',
          deactivatedAt: new Date('2026-12-02T00:00:00Z'),
          deactivatedReason: 'Alasan',
          komunitas
        },
        {
          id: 'm3',
          komunitasId: 'k3',
          role: 'ANGGOTA',
          memberCode: 'C3',
          status: 'INACTIVE',
          komunitas: { name: 'Ditolak', verificationStatus: 'REJECTED' }
        },
        { id: 'm4', komunitasId: 'k4', role: 'PETUGAS', memberCode: null, komunitas }
      ]
    });
    assert.deepEqual(
      out.memberships.map((m) => m.membershipId),
      ['m1', 'm4'],
      'tanpa status dianggap aktif'
    );
    assert.deepEqual(out.inactiveMemberships, [
      {
        membershipId: 'm2',
        komunitasId: 'k2',
        komunitasName: 'K',
        role: 'ANGGOTA',
        memberCode: 'C2',
        deactivatedAt: '2026-12-02T00:00:00.000Z',
        deactivatedReason: 'Alasan'
      }
    ]);
  });

  it('guard_menolak_tulis_untuk_pengguna_yang_semua_keanggotaannya_nonaktif', () => {
    const u = user([], [nonaktif]);
    for (const [method, path] of [
      ['POST', '/api/savings/mN/withdrawal-requests'],
      ['POST', '/api/waste-transactions/self-report'],
      ['POST', '/api/rewards/r1/redeem'],
      ['POST', '/api/market/komunitas/kN/orders'],
      ['POST', '/api/events/e1/register'],
      ['POST', '/api/community-feed/posts'],
      ['PATCH', '/api/community-feed/posts/p1'],
      ['DELETE', '/api/savings/withdrawal-requests/w1']
    ]) {
      assert.equal(isTulisAnggotaNonaktif(u, { method, originalUrl: path, params: {}, body: {} }), true, `${method} ${path}`);
    }
  });

  it('baca_dan_rute_akun_tetap_boleh', () => {
    const u = user([], [nonaktif]);
    for (const [method, path] of [
      ['GET', '/api/savings/mN/balance'],
      ['GET', '/api/points-wallet/mN/ledger'],
      ['GET', '/api/waste-transactions?anggotaMembershipId=mN'],
      ['PATCH', '/api/auth/me'],
      ['POST', '/api/auth/logout'],
      ['POST', '/api/auth/change-password'],
      ['PATCH', '/api/notifications/read-all'],
      ['POST', '/api/komunitas/join-requests']
    ]) {
      assert.equal(isTulisAnggotaNonaktif(u, { method, originalUrl: path, params: {}, body: {} }), false, `${method} ${path}`);
    }
  });

  it('pengguna_dengan_komunitas_aktif_lain_hanya_diblokir_untuk_komunitas_nonaktifnya', () => {
    const u = user([aktif], [nonaktif]);
    assert.equal(isTulisAnggotaNonaktif(u, { method: 'POST', originalUrl: '/api/x', params: { komunitasId: 'kN' } }), true);
    assert.equal(isTulisAnggotaNonaktif(u, { method: 'POST', originalUrl: '/api/x', params: { membershipId: 'mN' } }), true);
    assert.equal(isTulisAnggotaNonaktif(u, { method: 'POST', originalUrl: '/api/x', params: {}, body: { komunitasId: 'kN' } }), true);
    assert.equal(
      isTulisAnggotaNonaktif(u, { method: 'POST', originalUrl: '/api/savings/mA/withdrawal-requests', params: { membershipId: 'mA' } }),
      false
    );
    assert.equal(
      isTulisAnggotaNonaktif(u, {
        method: 'POST',
        originalUrl: '/api/waste-transactions/self-report',
        params: {},
        body: { komunitasId: 'kA' }
      }),
      false
    );
  });

  it('admin_global_dan_pengguna_tanpa_keanggotaan_nonaktif_tidak_terpengaruh', () => {
    assert.equal(
      isTulisAnggotaNonaktif(user([], [nonaktif], GlobalRole.SUPER_ADMIN), { method: 'POST', originalUrl: '/api/rewards/r/redeem' }),
      false
    );
    assert.equal(isTulisAnggotaNonaktif(user([], []), { method: 'POST', originalUrl: '/api/rewards/r/redeem' }), false);
    assert.equal(
      isTulisAnggotaNonaktif({ ...user([], []), inactiveMemberships: undefined }, { method: 'POST', originalUrl: '/api/rewards/r/redeem' }),
      false
    );
  });
});

describe('L15: pelacak login per IP + email', () => {
  it('email_berbeda_dari_ip_sama_berbeda_penghitung_dan_huruf_besar_disamakan', async () => {
    const a = await trackerLoginAkun({ ip: '1.2.3.4', body: { email: 'A@x.test ' } });
    const b = await trackerLoginAkun({ ip: '1.2.3.4', body: { email: 'a@x.test' } });
    const c = await trackerLoginAkun({ ip: '1.2.3.4', body: { email: 'b@x.test' } });
    const d = await trackerLoginAkun({ ip: '5.6.7.8', body: { email: 'a@x.test' } });
    assert.equal(a, b);
    assert.notEqual(a, c);
    assert.notEqual(a, d);
    assert.equal(await trackerLoginAkun({ ip: '1.2.3.4' }), '1.2.3.4|');
  });
});

describe('Review kode: guard nonaktif tahan variasi path, qr/scan, media, query, trust proxy', () => {
  it('normalisasi_path_huruf_besar_slash_ganda_trailing_dan_query', () => {
    const u = user([], [nonaktif]);
    for (const path of [
      '/api/SAVINGS/mN/withdrawal-requests',
      '/API/Savings/x',
      '/api//savings/x',
      '//api///savings//x',
      '/api/savings/',
      '/savings',
      '/api/Waste-Transactions/self-report?x=1',
      '/api/COMMUNITY-FEED/posts/',
      '/api/Correction-Requests'
    ]) {
      assert.equal(isTulisAnggotaNonaktif(u, { method: 'POST', originalUrl: path, params: {}, body: {} }), true, path);
    }
    assert.equal(normalisasiPathRute('/api//Savings/X/?a=B'), '/savings/x');
    assert.equal(isTulisAnggotaNonaktif(u, { method: 'post', originalUrl: '/api/SAVINGS/x' }), true);
  });

  it('qr_scan_diblokir_tetapi_pengecualian_sengaja_tetap_boleh', () => {
    const u = user([], [nonaktif]);
    assert.equal(isTulisAnggotaNonaktif(u, { method: 'POST', originalUrl: '/api/qr/scan' }), true);
    assert.equal(isTulisAnggotaNonaktif(u, { method: 'POST', originalUrl: '/api/QR/Scan/' }), true);
    for (const path of ['/api/media/upload', '/api/komunitas/invitations/i1/respond', '/api/komunitas/join-requests']) {
      assert.equal(isTulisAnggotaNonaktif(u, { method: 'POST', originalUrl: path }), false, path);
    }
    // R5: allowlist; GET (qr/me) selalu boleh.
    assert.equal(isTulisAnggotaNonaktif(u, { method: 'GET', originalUrl: '/api/qr/me' }), false);
  });

  it('unggah_media_nonaktif_total_hanya_folder_avatars', () => {
    const media = { assertValidImage: () => undefined, saveUpload: async () => ({ url: 'u', key: 'k' }) };
    const ctl = new MediaController(media as never);
    const file = { buffer: Buffer.alloc(0) } as never;
    const nonaktifTotal = user([], [nonaktif]);
    assert.equal(isNonaktifTotal(nonaktifTotal), true);
    assert.equal(isNonaktifTotal(user([aktif], [nonaktif])), false);
    assert.equal(isNonaktifTotal(user([], [nonaktif], GlobalRole.SUPER_ADMIN)), false);
    for (const folder of ['feed', 'misc', 'community', 'market-products', 'cash-receipts', undefined]) {
      assert.throws(
        () => ctl.upload(file, { folder, entityId: 'x' } as never, nonaktifTotal),
        (e: unknown) => {
          const r = e as { getStatus(): number; getResponse(): { data?: { code?: string } } };
          return r.getStatus() === 403 && r.getResponse().data?.code === 'MEMBERSHIP_INACTIVE';
        },
        String(folder)
      );
    }
    assert.doesNotThrow(() => ctl.upload(file, { folder: 'avatars' } as never, nonaktifTotal));
  });

  it('pesan_403_media_menyebut_pengurus_atau_admin', () => {
    const ctl = new MediaController({ assertValidImage: () => undefined, saveUpload: async () => ({}) } as never);
    const file = { buffer: Buffer.alloc(0) } as never;
    const anggota = user([aktif], []);
    for (const folder of ['knowledge-hub', 'market-products', 'community']) {
      assert.throws(() => ctl.upload(file, { folder } as never, anggota), /Hanya Pengurus atau Admin/, folder);
    }
  });

  it('query_bernama_bertipe_string_ditolak_400_bila_array_atau_objek', () => {
    const p = new QueryStringPipe();
    const meta = { type: 'query', data: 'weightKg', metatype: String } as never;
    assert.equal(p.transform('5', meta), '5');
    assert.equal(p.transform(undefined, meta), undefined);
    for (const v of [['1', '2'], { a: '1' }]) assert.throws(() => p.transform(v, meta), BadRequestException);
    // DTO query, body, dan param bukan urusan pipa ini.
    assert.deepEqual(p.transform(['a', 'b'], { type: 'query', metatype: Object } as never), ['a', 'b']);
    assert.deepEqual(p.transform(['a'], { type: 'query', data: 'x', metatype: Array } as never), ['a']);
    assert.deepEqual(p.transform(['a'], { type: 'body', data: 'x', metatype: String } as never), ['a']);
  });

  it('trust_proxy_dari_env_bawaan_false', () => {
    assert.equal(parseTrustProxy(undefined), false);
    assert.equal(parseTrustProxy(''), false);
    assert.equal(parseTrustProxy('false'), false);
    assert.equal(parseTrustProxy('0'), false);
    assert.equal(parseTrustProxy('true'), false);
    assert.equal(parseTrustProxy('1'), 1);
    assert.equal(parseTrustProxy(' 2 '), 2);
    assert.equal(parseTrustProxy('loopback'), 'loopback');
  });
});
