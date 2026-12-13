/**
 * Tes Task 2 (PR 3, P13 SEMENTARA): validasi blok konten di sisi server. Murni, tanpa DB.
 * PENGECUALIAN dari aturan "tes hanya tiga area": risiko XSS tersimpan di halaman publik.
 * Jalankan: pnpm test:knowledge
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BLOCK_LIMITS, buildSearchText, legacyBodyToContent, sanitizeContent } from './knowledge-blocks';

const OWN = 'http://localhost:3333/uploads/knowledge-hub/';
const opts = { isOwnImageUrl: (u: string) => u.startsWith(OWN) && !u.includes('..') };
const wrap = (...blocks: unknown[]) => ({ v: 1, blocks });
const rejects = (input: unknown, pattern: RegExp) => assert.throws(() => sanitizeContent(input, opts), pattern);

describe('sanitizeContent (Task 2)', () => {
  it('blok_valid_semua_jenis_lolos_dan_dibangun_ulang', () => {
    const out = sanitizeContent(
      wrap(
        { type: 'heading', level: 2, text: ' Judul ', extra: 'dibuang', id: 'x' },
        { type: 'paragraph', text: 'Baris satu\n\nBaris dua', onclick: 'alert(1)' },
        { type: 'bullets', items: ['a', 'b'] },
        { type: 'steps', items: ['langkah 1'] },
        { type: 'image', url: `${OWN}a.png`, alt: 'Botol', caption: 'Keterangan', style: 'x' },
        { type: 'note', text: 'Penting' },
        { type: 'link', url: 'https://example.org/path?q=1', label: 'Baca' }
      ),
      opts
    );
    assert.equal(out.blocks.length, 7);
    assert.deepEqual(out.blocks[0], { type: 'heading', level: 2, text: 'Judul' }, 'kunci tak dikenal dibuang dan teks dirapikan');
    assert.deepEqual(Object.keys(out.blocks[4]).sort(), ['alt', 'caption', 'type', 'url']);
  });

  it('blok_tidak_valid_atau_berbahaya_ditolak_server', () => {
    rejects(wrap({ type: 'script', text: 'x' }), /jenis blok tidak dikenal/);
    rejects(wrap({ type: 'html', html: '<b>x</b>' }), /jenis blok tidak dikenal/);
    rejects(wrap({ type: 'link', url: 'javascript:alert(1)', label: 'klik' }), /hanya boleh http atau https/);
    rejects(wrap({ type: 'link', url: 'JaVaScRiPt:alert(1)', label: 'klik' }), /http atau https|tidak valid/);
    rejects(wrap({ type: 'link', url: 'data:text/html,<script>alert(1)</script>', label: 'klik' }), /http atau https/);
    rejects(wrap({ type: 'link', url: 'https://user:pass@example.org/', label: 'klik' }), /nama pengguna atau kata sandi/);
    rejects(wrap({ type: 'link', url: 'bukan url', label: 'klik' }), /bukan alamat yang valid/);
    rejects(wrap({ type: 'image', url: 'https://evil.example/pelacak.png', alt: 'x' }), /media sistem/);
    rejects(wrap({ type: 'image', url: `${OWN}../../etc/passwd`, alt: 'x' }), /media sistem/);
    rejects(wrap({ type: 'image', url: `${OWN}a.png`, alt: '' }), /teks alternatif wajib diisi/);
    rejects(wrap({ type: 'image', url: `${OWN}a.png`, alt: '   ' }), /teks alternatif wajib diisi/);
    rejects(wrap({ type: 'image', url: `${OWN}a.png` }), /teks alternatif harus berupa teks/);
    rejects(wrap({ type: 'heading', level: 1, text: 'x' }), /tingkat judul/);
    rejects(wrap({ type: 'paragraph', text: 'x'.repeat(BLOCK_LIMITS.paragraph + 1) }), /maksimal/);
    rejects(wrap({ type: 'bullets', items: [] }), /tidak boleh kosong/);
    rejects(wrap({ type: 'bullets', items: Array(BLOCK_LIMITS.listItems + 1).fill('a') }), /maksimal/);
    rejects(wrap(...Array(BLOCK_LIMITS.maxBlocks + 1).fill({ type: 'paragraph', text: 'a' })), /maksimal 100 blok/);
    rejects({ v: 2, blocks: [] }, /Versi konten/);
    rejects('bukan objek', /Konten tidak valid/);
    rejects({ v: 1 }, /daftar blok/);
    rejects(wrap(null), /bentuk blok/);
    rejects(wrap({ type: 'paragraph', text: 123 }), /harus berupa teks/);
  });

  it('teks_berisi_script_tetap_teks_dan_karakter_kontrol_dibuang', () => {
    const out = sanitizeContent(wrap({ type: 'paragraph', text: '<script>alert(1)</script>\u0000 halo\u0007' }), opts);
    assert.equal(
      out.blocks[0].type === 'paragraph' && out.blocks[0].text,
      '<script>alert(1)</script> halo',
      'tidak diubah menjadi HTML, hanya dibersihkan dari karakter kontrol'
    );
  });

  it('konten_terlalu_besar_ditolak', () => {
    const big = Array.from({ length: 60 }, () => ({ type: 'paragraph', text: 'a'.repeat(BLOCK_LIMITS.paragraph) }));
    rejects(wrap(...big), /maksimal 100 blok|terlalu besar/);
  });
});

describe('buildSearchText dan legacyBodyToContent (Task 2)', () => {
  it('teks_pencarian_memuat_judul_ringkasan_blok_tag_dan_kode_huruf_kecil', () => {
    const content = sanitizeContent(wrap({ type: 'paragraph', text: 'Cuci Botol PET' }, { type: 'steps', items: ['Lepas Tutup'] }), opts);
    const text = buildSearchText({
      title: 'Cara MEMILAH',
      summary: 'Ringkas',
      content,
      tags: ['Plastik'],
      codeNames: ['PET botol bening']
    });
    for (const word of ['cara memilah', 'ringkas', 'cuci botol pet', 'lepas tutup', 'plastik', 'pet botol bening'])
      assert.ok(text.includes(word), word);
    assert.equal(text, text.toLowerCase());
  });

  it('konten_lama_body_menjadi_blok_paragraf_di_memori', () => {
    const c = legacyBodyToContent('Paragraf satu.\n\nParagraf dua.\r\n\r\n\r\nParagraf tiga.');
    assert.deepEqual(
      c.blocks.map((b) => b.type === 'paragraph' && b.text),
      ['Paragraf satu.', 'Paragraf dua.', 'Paragraf tiga.']
    );
    assert.deepEqual(legacyBodyToContent('').blocks, []);
  });

  it('konten_lama_panjang_dipecah_tanpa_kehilangan_teks', () => {
    const long = 'a'.repeat(BLOCK_LIMITS.paragraph * 2 + 123);
    const c = legacyBodyToContent(long);
    const joined = c.blocks.map((b) => (b.type === 'paragraph' ? b.text : '')).join('');
    assert.equal(joined.length, long.length, 'tidak ada teks yang terpotong');
    assert.ok(c.blocks.every((b) => b.type === 'paragraph' && b.text.length <= BLOCK_LIMITS.paragraph));
    assert.doesNotThrow(() => sanitizeContent(c, opts), 'hasilnya lolos validasi blok');
  });
});
