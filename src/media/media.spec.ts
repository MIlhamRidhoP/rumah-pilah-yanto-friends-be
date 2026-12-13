/**
 * Penguatan unggah media (PR 3, temuan 5). Murni: tanpa database. Berkas disimpan dengan ekstensi yang ditentukan dari ISI berkas
 * (tanda tangan gambar), bukan dari nama pilihan klien, dan berkas statis disajikan dengan `nosniff` (+ unduhan paksa bila bukan gambar).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { AuthUser } from '@green-community/types';
import { MediaController } from './media.controller';
import { MediaService } from './media.service';
import { applyStaticHeaders } from './static-headers';

const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('<script>alert(1)</script>')]);
const JPEG_BYTES = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)]);
const GIF_BYTES = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(16)]);
const WEBP_BYTES = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)]);

function service() {
  const saved: string[] = [];
  const svc = new MediaService(
    {
      save: async (_buf: Buffer, key: string) => {
        saved.push(key);
        return { url: `http://localhost:3333/uploads/${key}`, key };
      }
    },
    { get: (k: string) => (k === 'APP_PUBLIC_URL' ? 'http://localhost:3333' : undefined) }
  );
  return { svc, saved };
}

const file = (originalname: string, buffer: Buffer, mimetype = 'image/png') =>
  ({ originalname, buffer, mimetype, size: buffer.length }) as unknown as Express.Multer.File;

describe('unggah media: ekstensi dari isi berkas', () => {
  it('berkas_html_berawalan_byte_png_disimpan_dengan_ekstensi_png', async () => {
    const { svc, saved } = service();
    await svc.saveUpload(file('x.html', PNG_BYTES), 'knowledge-hub');
    assert.equal(saved.length, 1);
    assert.match(saved[0], /\.png$/, saved[0]);
    assert.doesNotMatch(saved[0], /html/i, 'ekstensi pilihan klien tidak ikut');
  });

  it('ekstensi_ganda_dan_nama_berbahaya_dinetralkan', async () => {
    const { svc, saved } = service();
    await svc.saveUpload(file('evil.php.svg', PNG_BYTES), 'knowledge-hub');
    await svc.saveUpload(file('../../etc/passwd', PNG_BYTES), 'knowledge-hub');
    await svc.saveUpload(file('.html', PNG_BYTES), 'knowledge-hub');
    for (const key of saved) {
      const name = key.split('/').pop() as string;
      assert.match(name, /^[0-9]+-[0-9a-f]{12}-[a-zA-Z0-9_-]+\.png$/, name);
      // Titik hanya satu (sebelum ekstensi gambar); sisa nama asli hanya label dengan karakter aman.
      assert.equal(name.split('.').length, 2, name);
      assert.doesNotMatch(name, /\.(php|svg|html)/i, name);
    }
  });

  it('ekstensi_mengikuti_jenis_gambar_yang_terdeteksi', async () => {
    const { svc, saved } = service();
    await svc.saveUpload(file('a.png', JPEG_BYTES), 'misc');
    await svc.saveUpload(file('a.jpg', GIF_BYTES), 'misc');
    await svc.saveUpload(file('a.gif', WEBP_BYTES), 'misc');
    assert.match(saved[0], /\.jpg$/);
    assert.match(saved[1], /\.gif$/);
    assert.match(saved[2], /\.webp$/);
  });

  it('isi_bukan_gambar_ditolak_walau_mimetype_dan_nama_mengaku_gambar', async () => {
    const { svc, saved } = service();
    await assert.rejects(
      () => svc.saveUpload(file('a.png', Buffer.from('<html><script>1</script></html>'), 'image/png'), 'knowledge-hub'),
      BadRequestException
    );
    await assert.rejects(() => svc.saveUpload(file('a.png', Buffer.alloc(4), 'image/png'), 'knowledge-hub'), BadRequestException);
    assert.equal(saved.length, 0, 'tidak ada yang sampai ke penyimpanan');
  });

  it('url_hasil_unggah_dikenali_sebagai_media_sistem', async () => {
    const { svc, saved } = service();
    const { url } = await svc.saveUpload(file('foto bagus.html', PNG_BYTES), 'knowledge-hub');
    assert.equal(svc.isOwnMediaUrl(url, 'knowledge-hub'), true, `${url} (${saved[0]})`);
  });
});

describe('berkas statis: header keamanan', () => {
  const headersFor = (path: string) => {
    const h: Record<string, string> = {};
    applyStaticHeaders({ setHeader: (k: string, v: string) => (h[k.toLowerCase()] = v) }, path);
    return h;
  };

  it('semua_berkas_nosniff_gambar_tanpa_unduhan_paksa', () => {
    for (const p of ['/s/knowledge-hub/1-ab-foto.png', '/s/a/b.JPG', '/s/a/b.jpeg', '/s/a/b.gif', '/s/a/b.webp']) {
      const h = headersFor(p);
      assert.equal(h['x-content-type-options'], 'nosniff', p);
      assert.equal(h['content-disposition'], undefined, p);
    }
  });

  it('bukan_gambar_diunduh_paksa_dan_nosniff', () => {
    for (const p of ['/s/a/x.html', '/s/a/x.svg', '/s/a/x.pdf', '/s/a/tanpa-ekstensi', '/s/a/x.png.html']) {
      const h = headersFor(p);
      assert.equal(h['x-content-type-options'], 'nosniff', p);
      assert.match(h['content-disposition'] ?? '', /^attachment/, p);
    }
  });
});

describe('unggah ke folder knowledge-hub: Pengurus atau admin global (PDF Ilham 7)', () => {
  const pngFile = file('foto.png', PNG_BYTES);
  const actor = (globalRole: string | null, komunitasRole?: string) =>
    ({
      id: 'u1',
      globalRole,
      memberships: komunitasRole ? [{ membershipId: 'm1', komunitasId: 'k1', role: komunitasRole }] : []
    }) as unknown as AuthUser;
  const controllerWithSaved = () => {
    const { svc, saved } = service();
    return { controller: new MediaController(svc), saved };
  };

  it('anggota_petugas_dan_tanpa_keanggotaan_ditolak_dan_tidak_ada_yang_tersimpan', async () => {
    const { controller, saved } = controllerWithSaved();
    for (const komunitasRole of [undefined, 'ANGGOTA', 'PETUGAS']) {
      assert.throws(
        () => controller.upload(pngFile, { folder: 'knowledge-hub' }, actor(null, komunitasRole)),
        ForbiddenException,
        String(komunitasRole)
      );
    }
    assert.equal(saved.length, 0);
  });

  it('pengurus_dan_admin_global_boleh_dan_folder_lain_tidak_terpengaruh', async () => {
    const { controller, saved } = controllerWithSaved();
    await controller.upload(pngFile, { folder: 'knowledge-hub' }, actor(null, 'PENGURUS'));
    await controller.upload(pngFile, { folder: 'knowledge-hub' }, actor('SUPER_ADMIN'));
    await controller.upload(pngFile, { folder: 'knowledge-hub' }, actor('REGIONAL_ADMIN'));
    await controller.upload(pngFile, { folder: 'avatars' }, actor(null));
    assert.equal(saved.length, 4);
    assert.match(saved[0], /^knowledge-hub\//);
    assert.match(saved[3], /^avatars\/u1\//, 'anggota tetap boleh mengunggah avatar miliknya');
  });
});

describe('unggah ke folder market-products: hanya Pengurus atau admin global', () => {
  const pngFile = file('produk.png', PNG_BYTES);
  const actor = (globalRole: string | null, roles: string[]) =>
    ({
      id: 'u1',
      globalRole,
      memberships: roles.map((role, i) => ({ membershipId: `m${i}`, komunitasId: `k${i}`, role }))
    }) as unknown as AuthUser;
  const controllerWithSaved = () => {
    const { svc, saved } = service();
    return { controller: new MediaController(svc), saved };
  };

  it('anggota_petugas_dan_pengguna_tanpa_keanggotaan_ditolak', () => {
    const { controller, saved } = controllerWithSaved();
    for (const who of [actor(null, []), actor(null, ['ANGGOTA']), actor(null, ['PETUGAS']), actor(null, ['ANGGOTA', 'PETUGAS'])]) {
      assert.throws(() => controller.upload(pngFile, { folder: 'market-products' }, who), ForbiddenException);
    }
    assert.equal(saved.length, 0);
  });

  it('pengurus_dan_admin_global_boleh_dan_folder_lain_tidak_terpengaruh', async () => {
    const { controller, saved } = controllerWithSaved();
    await controller.upload(pngFile, { folder: 'market-products' }, actor(null, ['PENGURUS']));
    await controller.upload(pngFile, { folder: 'market-products' }, actor('SUPER_ADMIN', []));
    await controller.upload(pngFile, { folder: 'avatars' }, actor(null, ['ANGGOTA']));
    assert.equal(saved.length, 3);
    assert.match(saved[0], /^market-products\//);
  });
});

describe('B8: folder media lama dibatasi ke admin global atau Pengurus', () => {
  const pngFile = file('lama.png', PNG_BYTES);
  const actor = (globalRole: string | null, roles: string[] = []) =>
    ({
      id: 'u1',
      globalRole,
      memberships: roles.map((role, i) => ({ membershipId: `m${i}`, komunitasId: `k${i}`, role }))
    }) as unknown as AuthUser;
  const controllerWithSaved = () => {
    const { svc, saved } = service();
    return { controller: new MediaController(svc), saved };
  };

  it('folder_community_hanya_pengurus_atau_admin_global', async () => {
    const { controller, saved } = controllerWithSaved();
    for (const who of [actor(null, []), actor(null, ['ANGGOTA']), actor(null, ['PETUGAS'])]) {
      assert.throws(() => controller.upload(pngFile, { folder: 'community' }, who), ForbiddenException);
    }
    assert.equal(saved.length, 0);
    await controller.upload(pngFile, { folder: 'community' }, actor(null, ['PENGURUS']));
    await controller.upload(pngFile, { folder: 'community' }, actor('SUPER_ADMIN'));
    await controller.upload(pngFile, { folder: 'community' }, actor('REGIONAL_ADMIN'));
    assert.equal(saved.length, 3);
    assert.ok(saved.every((k) => k.startsWith('community/')));
  });

  it('folder_deposits_verification_misc_dan_default_hanya_admin_global', async () => {
    const { controller, saved } = controllerWithSaved();
    const nonAdmins = [actor(null, []), actor(null, ['ANGGOTA']), actor(null, ['PETUGAS']), actor(null, ['PENGURUS'])];
    for (const folder of ['deposits', 'verification', 'misc', undefined] as const) {
      for (const who of nonAdmins) {
        assert.throws(() => controller.upload(pngFile, folder ? { folder } : {}, who), ForbiddenException, String(folder));
      }
    }
    assert.equal(saved.length, 0);
    await controller.upload(pngFile, { folder: 'deposits' }, actor('SUPER_ADMIN'));
    await controller.upload(pngFile, { folder: 'verification' }, actor('REGIONAL_ADMIN'));
    await controller.upload(pngFile, { folder: 'misc' }, actor('SUPER_ADMIN'));
    await controller.upload(pngFile, {}, actor('SUPER_ADMIN'));
    assert.equal(saved.length, 4);
  });
});
