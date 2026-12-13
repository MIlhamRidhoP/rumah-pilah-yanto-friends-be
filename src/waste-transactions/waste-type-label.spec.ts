/**
 * PERBAIKAN-11 (UK09): deskripsi Riwayat Poin memakai nama jenis sampah yang ramah ("Setoran Plastik"), bukan enum mentah
 * ("Setoran PLASTIK"). Tanpa database. Jalankan: pnpm exec tsx --test src/waste-transactions/waste-type-label.spec.ts
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { wasteTypeText } from './waste-type-label';

describe('UK09 label jenis sampah', () => {
  it('enum menjadi nama Indonesia (sama dengan label FE)', () => {
    assert.equal(wasteTypeText('PLASTIK'), 'Plastik');
    assert.equal(wasteTypeText('LAIN_LAIN'), 'Lain-lain');
    assert.equal(wasteTypeText('CAMPUR'), 'Sampah Campur');
    assert.equal(wasteTypeText('BIJIH_PLASTIK'), 'Bijih Plastik');
  });

  it('nilai khusus "campuran" dan nilai tak dikenal tetap aman', () => {
    assert.equal(wasteTypeText('campuran'), 'campuran');
    assert.equal(wasteTypeText('BARU_X'), 'BARU_X');
  });
});
