/** Normalisasi nomor untuk tautan wa.me (PR 4). Murni: tanpa database. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeWaNumber, waUrl } from './market-phone';

describe('normalisasi nomor WA', () => {
  it('awalan_0_menjadi_62_dan_pemisah_dibuang', () => {
    for (const [input, expected] of [
      ['081234567890', '6281234567890'],
      ['0812-3456-7890', '6281234567890'],
      ['0812 3456 7890', '6281234567890'],
      ['(0812) 3456.7890', '6281234567890'],
      ['+62 812-3456-7890', '6281234567890'],
      ['+6281234567890', '6281234567890'],
      ['6281234567890', '6281234567890'],
      ['0062 812 3456 7890', '6281234567890'],
      ['81234567890', '6281234567890'],
      ['  08123456789  ', '628123456789']
    ] as const) {
      assert.equal(normalizeWaNumber(input), expected, input);
    }
  });

  it('nomor_tidak_sah_menjadi_null_agar_tombol_disembunyikan', () => {
    for (const input of [
      null,
      undefined,
      '',
      '   ',
      '-',
      'abc',
      '0812abc3456',
      '08',
      '0812',
      '+1 555 123 4567',
      '12345678901234567890',
      '0812-3456-7890 ext 5',
      '+62',
      '0',
      '08123456789012345678'
    ]) {
      assert.equal(normalizeWaNumber(input as never), null, String(input));
    }
  });

  it('waUrl_hanya_untuk_nomor_sah_dan_tanpa_parameter_lain', () => {
    assert.equal(waUrl('0812-3456-7890'), 'https://wa.me/6281234567890');
    assert.equal(waUrl(''), null);
    assert.equal(waUrl(null), null);
    assert.equal(waUrl('abc'), null);
  });
});
