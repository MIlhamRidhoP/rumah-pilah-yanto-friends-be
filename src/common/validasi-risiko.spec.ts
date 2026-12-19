/**
 * PERBAIKAN-7 (D21, C20, A25, C07, B08): validasi DTO dan parameter yang dulu lolos (teks tanpa batas, telepon "abc", URL javascript:,
 * angka di luar batas kolom = 500), serta header keamanan. Tanpa database.
 * Jalankan: pnpm exec tsx --test src/common/validasi-risiko.spec.ts
 */
import 'reflect-metadata';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { RegisterDto } from '../auth/dto/register.dto';
import { UpdateProfileDto } from '../auth/dto/update-profile.dto';
import { CreateEventDto } from '../events/dto/create-event.dto';
import { UpdateEventDto } from '../events/dto/update-event.dto';
import { AddMemberDto } from '../komunitas/dto/add-member.dto';
import { RegisterKomunitasDto } from '../komunitas/dto/register-komunitas.dto';
import { UpdateKomunitasDto } from '../komunitas/dto/update-komunitas.dto';
import { VerifyKomunitasDto } from '../komunitas/dto/verify-komunitas.dto';
import { PointsWalletController } from '../points-wallet/points-wallet.controller';
import { CreateRewardDto } from '../rewards/dto/create-reward.dto';
import { UpdateRewardDto } from '../rewards/dto/update-reward.dto';
import { UpdateUserDto } from '../users/dto/update-user.dto';
import { UsersController } from '../users/users.controller';
import { CreateCatalogItemDto } from '../waste-catalog/dto/create-catalog-item.dto';
import { UpdatePriceDto } from '../waste-catalog/dto/update-price.dto';
import { CreateWasteTransactionLineDto } from '../waste-transactions/dto/create-waste-transaction-line.dto';
import { CreateWasteTransactionDto } from '../waste-transactions/dto/create-waste-transaction.dto';
import { applySecurityHeaders } from './http/security-headers';

async function errorsOf(cls: new () => object, plain: object): Promise<string[]> {
  const errors = await validate(plainToInstance(cls, plain), { whitelist: true });
  return errors.map((e) => e.property);
}

const LINE = { material: 'Botol PET', qty: 1, uom: 'KG', unitPrice: 1000 };

describe('D21: teks, telepon, koordinat, dan URL divalidasi di BE', () => {
  it('nama_komunitas_spasi_saja_atau_terlalu_panjang_ditolak', async () => {
    assert.deepEqual(await errorsOf(UpdateKomunitasDto, { name: '   ' }), ['name']);
    assert.deepEqual(await errorsOf(UpdateKomunitasDto, { name: 'x'.repeat(3000) }), ['name']);
    assert.deepEqual(await errorsOf(UpdateKomunitasDto, { name: '  TPS Melati  ' }), []);
  });

  it('nama_komunitas_dipangkas', async () => {
    const dto = plainToInstance(UpdateKomunitasDto, { name: '  TPS Melati  ' });
    assert.equal(dto.name, 'TPS Melati');
  });

  it('deskripsi_alamat_narahubung_terlalu_panjang_ditolak', async () => {
    assert.deepEqual(await errorsOf(UpdateKomunitasDto, { description: 'x'.repeat(100_000) }), ['description']);
    assert.deepEqual(await errorsOf(UpdateKomunitasDto, { address: 'x'.repeat(5000) }), ['address']);
    assert.deepEqual(await errorsOf(UpdateKomunitasDto, { contactName: 'x'.repeat(5000) }), ['contactName']);
  });

  it('koordinat_di_luar_bumi_ditolak', async () => {
    assert.deepEqual(await errorsOf(UpdateKomunitasDto, { lat: 999 }), ['lat']);
    assert.deepEqual(await errorsOf(UpdateKomunitasDto, { lng: -999 }), ['lng']);
    assert.deepEqual(await errorsOf(UpdateKomunitasDto, { lat: -6.9, lng: 107.6 }), []);
  });

  it('telepon_narahubung_huruf_ditolak_kosong_boleh', async () => {
    assert.deepEqual(await errorsOf(UpdateKomunitasDto, { contactPhone: 'abc' }), ['contactPhone']);
    assert.deepEqual(await errorsOf(UpdateKomunitasDto, { contactPhone: '' }), []);
    assert.deepEqual(await errorsOf(UpdateKomunitasDto, { contactPhone: '0812-3456-7890' }), []);
  });

  it('foto_komunitas_javascript_ditolak', async () => {
    assert.deepEqual(await errorsOf(UpdateKomunitasDto, { photoUrl: 'javascript:alert(1)' }), ['photoUrl']);
  });

  it('tambah_anggota_nama_kosong_html_panjang_dan_telepon_huruf_ditolak', async () => {
    const base = { email: 'a@contoh.test', role: 'ANGGOTA' };
    assert.deepEqual(await errorsOf(AddMemberDto, { ...base, name: '   ' }), ['name']);
    assert.deepEqual(await errorsOf(AddMemberDto, { ...base, name: `<b>${'x'.repeat(5000)}</b>` }), ['name']);
    assert.deepEqual(await errorsOf(AddMemberDto, { ...base, name: 'Agus', phone: 'abc' }), ['phone']);
    assert.deepEqual(await errorsOf(AddMemberDto, { ...base, name: 'Agus', rtRw: 'x'.repeat(100) }), ['rtRw']);
    assert.deepEqual(await errorsOf(AddMemberDto, { ...base, name: 'Agus', phone: '081234567890', rtRw: '01/02' }), []);
  });

  it('hadiah_nama_panjang_dan_gambar_javascript_ditolak', async () => {
    const base = { category: 'VOUCHER', costPoints: 10 };
    assert.deepEqual(await errorsOf(CreateRewardDto, { ...base, name: 'x'.repeat(5000) }), ['name']);
    assert.deepEqual(await errorsOf(CreateRewardDto, { ...base, name: '   ' }), ['name']);
    assert.deepEqual(await errorsOf(CreateRewardDto, { ...base, name: 'Voucher', imageUrl: 'javascript:alert(1)' }), ['imageUrl']);
    assert.deepEqual(await errorsOf(UpdateRewardDto, { imageUrl: 'javascript:alert(1)' }), ['imageUrl']);
    assert.deepEqual(await errorsOf(CreateRewardDto, { ...base, name: 'Voucher', imageUrl: 'https://contoh.test/a.png' }), []);
  });

  it('material_baris_dan_foto_setoran_dibatasi', async () => {
    assert.deepEqual(await errorsOf(CreateWasteTransactionLineDto, { ...LINE, material: 'x'.repeat(5000) }), ['material']);
    assert.deepEqual(await errorsOf(CreateWasteTransactionLineDto, LINE), []);
    const tx = { komunitasId: 'k', wasteType: 'PLASTIK', lines: [LINE] };
    assert.ok((await errorsOf(CreateWasteTransactionDto, { ...tx, photoUrl: 'javascript:alert(1)' })).includes('photoUrl'));
  });

  it('telepon_profil_admin_dan_daftar_huruf_ditolak', async () => {
    assert.deepEqual(await errorsOf(UpdateProfileDto, { phone: 'abc123' }), ['phone']);
    assert.deepEqual(await errorsOf(UpdateProfileDto, { phone: null }), []);
    assert.deepEqual(await errorsOf(UpdateUserDto, { phone: 'abc' }), ['phone']);
    assert.deepEqual(await errorsOf(RegisterDto, { name: 'Agus', email: 'a@contoh.test', password: 'rahasia1', phone: 'abc' }), ['phone']);
    assert.deepEqual(await errorsOf(RegisterDto, { name: '   ', email: 'a@contoh.test', password: 'rahasia1' }), ['name']);
  });

  it('daftar_komunitas_spasi_panjang_dan_telepon_huruf_ditolak', async () => {
    const valid = {
      komunitasName: '  TPS Melati  ',
      kecamatan: 'Antapani',
      kelurahan: 'Antapani Wetan',
      address: 'Jl. Melati No. 1',
      contactName: 'Ibu Sari',
      contactPhone: '0812-3456-7890',
      email: 'sari@contoh.test',
      password: 'Sampah#Bandung9',
      facilities: ['PLASTIK']
    };
    assert.deepEqual(await errorsOf(RegisterKomunitasDto, valid), []);
    const trimmed = plainToInstance(RegisterKomunitasDto, valid);
    assert.equal(trimmed.komunitasName, 'TPS Melati');

    assert.deepEqual(await errorsOf(RegisterKomunitasDto, { ...valid, komunitasName: '   ' }), ['komunitasName']);
    assert.deepEqual(await errorsOf(RegisterKomunitasDto, { ...valid, komunitasName: 'x'.repeat(121) }), ['komunitasName']);
    assert.deepEqual(await errorsOf(RegisterKomunitasDto, { ...valid, kecamatan: '   ' }), ['kecamatan']);
    assert.deepEqual(await errorsOf(RegisterKomunitasDto, { ...valid, kecamatan: 'x'.repeat(101) }), ['kecamatan']);
    assert.deepEqual(await errorsOf(RegisterKomunitasDto, { ...valid, kelurahan: '   ' }), ['kelurahan']);
    assert.deepEqual(await errorsOf(RegisterKomunitasDto, { ...valid, kelurahan: 'x'.repeat(101) }), ['kelurahan']);
    assert.deepEqual(await errorsOf(RegisterKomunitasDto, { ...valid, address: '   ' }), ['address']);
    assert.deepEqual(await errorsOf(RegisterKomunitasDto, { ...valid, address: 'x'.repeat(301) }), ['address']);
    assert.deepEqual(await errorsOf(RegisterKomunitasDto, { ...valid, contactName: '   ' }), ['contactName']);
    assert.deepEqual(await errorsOf(RegisterKomunitasDto, { ...valid, contactName: 'x'.repeat(101) }), ['contactName']);
    assert.deepEqual(await errorsOf(RegisterKomunitasDto, { ...valid, contactPhone: '   ' }), ['contactPhone']);
    assert.deepEqual(await errorsOf(RegisterKomunitasDto, { ...valid, contactPhone: 'abc' }), ['contactPhone']);
  });
});

describe('C20: angka di luar batas kolom dan teks wajib kosong = 400, bukan 500', () => {
  it('biaya_hadiah_dan_stok_di_atas_int4_ditolak', async () => {
    const base = { name: 'Voucher', category: 'VOUCHER' };
    assert.deepEqual(await errorsOf(CreateRewardDto, { ...base, costPoints: 1e12 }), ['costPoints']);
    assert.deepEqual(await errorsOf(CreateRewardDto, { ...base, costPoints: 10, stock: 3e9 }), ['stock']);
    assert.deepEqual(await errorsOf(UpdateRewardDto, { costPoints: 1e12 }), ['costPoints']);
  });

  it('poin_event_di_atas_int4_dan_judul_kosong_ditolak', async () => {
    const base = { title: 'Kerja bakti', description: 'Isi', startsAt: '2026-12-01T08:00:00.000Z' };
    assert.deepEqual(await errorsOf(CreateEventDto, { ...base, pointsReward: 1e10 }), ['pointsReward']);
    assert.deepEqual(await errorsOf(CreateEventDto, { ...base, capacity: 1e10 }), ['capacity']);
    assert.deepEqual(await errorsOf(CreateEventDto, { ...base, title: '   ' }), ['title']);
    assert.deepEqual(await errorsOf(UpdateEventDto, { title: '' }), ['title']);
    assert.deepEqual(await errorsOf(UpdateEventDto, { pointsReward: 1e10 }), ['pointsReward']);
    assert.deepEqual(await errorsOf(CreateEventDto, base), []);
  });

  it('harga_katalog_di_atas_decimal_12_2_ditolak', async () => {
    assert.deepEqual(await errorsOf(UpdatePriceDto, { price: 1e15 }), ['price']);
    assert.deepEqual(await errorsOf(UpdatePriceDto, { price: 5200 }), []);
    const item = { sku: 'P-1', name: 'Botol', category: 'PLASTIK', uom: 'KG' };
    assert.deepEqual(await errorsOf(CreateCatalogItemDto, { ...item, currentPrice: 1e15 }), ['currentPrice']);
  });

  it('cabut_peran_dengan_parameter_tidak_dikenal_400_tanpa_menyentuh_service', () => {
    let called = false;
    const controller = new UsersController({ revokeGlobalRole: () => (called = true) } as never, null as never);
    assert.throws(() => controller.revokeGlobalRole('u1', 'FOO' as never, { id: 'admin' } as never), BadRequestException);
    assert.equal(called, false);
    controller.revokeGlobalRole('u1', 'REGIONAL_ADMIN', { id: 'admin' } as never);
    assert.equal(called, true);
  });

  it('B08_halaman_ledger_poin_nol_atau_bukan_angka_400', async () => {
    let reads = 0;
    const service = { assertAccess: async () => undefined, getLedger: async () => (reads += 1) };
    const controller = new PointsWalletController(service as never);
    const user = { id: 'u' } as never;
    await assert.rejects(controller.getLedger('m', user, '0'), BadRequestException);
    await assert.rejects(controller.getLedger('m', user, 'abc'), BadRequestException);
    await assert.rejects(controller.getLedger('m', user, '1', '0'), BadRequestException);
    await assert.rejects(controller.getLedger('m', user, '1', '100000'), BadRequestException);
    assert.equal(reads, 0);
    await controller.getLedger('m', user, '2', '30');
    assert.equal(reads, 1);
  });
});

describe('C07: catatan verifikasi dibatasi', () => {
  it('catatan_lebih_dari_300_karakter_ditolak', async () => {
    assert.deepEqual(await errorsOf(VerifyKomunitasDto, { status: 'REJECTED', note: 'x'.repeat(301) }), ['note']);
    assert.deepEqual(await errorsOf(VerifyKomunitasDto, { status: 'REJECTED', note: 'Dokumen kurang' }), []);
  });
});

describe('A25: header keamanan', () => {
  function headersFor(path: string, production: boolean) {
    const headers: Record<string, string> = {};
    applySecurityHeaders({ setHeader: (n, v) => (headers[n] = v) }, path, production);
    return headers;
  }

  it('respons_api_membawa_nosniff_frame_deny_referrer_dan_csp', () => {
    const h = headersFor('/api/auth/me', false);
    assert.equal(h['X-Content-Type-Options'], 'nosniff');
    assert.equal(h['X-Frame-Options'], 'DENY');
    assert.equal(h['Referrer-Policy'], 'no-referrer');
    assert.match(h['Content-Security-Policy'], /default-src 'none'/);
    assert.equal(h['Strict-Transport-Security'], undefined);
  });

  it('hsts_hanya_di_produksi_dan_swagger_tanpa_csp', () => {
    assert.match(headersFor('/api/x', true)['Strict-Transport-Security'], /max-age=/);
    assert.equal(headersFor('/api/docs', false)['Content-Security-Policy'], undefined);
    assert.equal(headersFor('/uploads/avatars/a.png', false)['Content-Security-Policy'], undefined);
  });
});
