/**
 * PERBAIKAN-11 (A12): pesan galat validasi DTO berbahasa Indonesia. Pesan bawaan class-validator (Inggris, "x must be ...")
 * diterjemahkan oleh exceptionFactory ValidationPipe; pesan kustom DTO (sudah Indonesia) dibiarkan apa adanya. Tanpa database.
 * Jalankan: pnpm exec tsx --test src/common/validasi-pesan.spec.ts
 */
import 'reflect-metadata';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { LoginDto } from '../auth/dto/login.dto';
import { RegisterDto } from '../auth/dto/register.dto';
import { CreateWasteTransactionDto } from '../waste-transactions/dto/create-waste-transaction.dto';
import { validationExceptionFactory } from './validation-messages';

const pipe = new ValidationPipe({
  whitelist: true,
  transform: true,
  forbidNonWhitelisted: false,
  exceptionFactory: validationExceptionFactory
});

async function messagesOf(metatype: new () => object, value: object): Promise<string[]> {
  try {
    await pipe.transform(value, { type: 'body', metatype });
  } catch (err) {
    assert.ok(err instanceof BadRequestException, 'galat validasi tetap 400');
    const body = err.getResponse() as { message: string[] | string };
    return Array.isArray(body.message) ? body.message : [body.message];
  }
  assert.fail('seharusnya ditolak');
}

const ENGLISH = /\b(must|should|shorter|longer|each value|nested property)\b/i;

describe('A12 pesan validasi berbahasa Indonesia', () => {
  it('nama lebih dari 120 karakter: pesan Indonesia menyebut batasnya', async () => {
    const msgs = await messagesOf(RegisterDto, { name: 'a'.repeat(121), email: 'a@b.co', password: 'rahasia1' });
    assert.equal(msgs.length, 1);
    assert.doesNotMatch(msgs[0], ENGLISH);
    assert.match(msgs[0], /Nama/);
    assert.match(msgs[0], /120/);
  });

  it('kata sandi terlalu pendek dan bukan teks: Indonesia', async () => {
    const msgs = await messagesOf(LoginDto, { email: 'a@b.co', password: 12 });
    assert.ok(msgs.length >= 1);
    for (const m of msgs) assert.doesNotMatch(m, ENGLISH);
    assert.ok(msgs.some((m) => /Kata sandi/.test(m)));
  });

  it('pesan kustom DTO yang sudah Indonesia tidak diubah', async () => {
    const msgs = await messagesOf(LoginDto, { email: 'bukan-email', password: 'rahasia1' });
    assert.deepEqual(msgs, ['Format email tidak valid']);
  });

  it('galat di objek bertingkat (baris setoran) ikut diterjemahkan dengan nama kolomnya', async () => {
    const msgs = await messagesOf(CreateWasteTransactionDto, {
      komunitasId: 'k1',
      totalWeightKg: 1,
      lines: [{ material: 'Botol', qty: 'banyak', uom: 'KG', unitPrice: 0 }]
    });
    assert.ok(msgs.length >= 1, msgs.join(' | '));
    for (const m of msgs) assert.doesNotMatch(m, ENGLISH);
    assert.ok(
      msgs.some((m) => /lines\.0\.qty|Jumlah/.test(m)),
      msgs.join(' | ')
    );
  });
});
