/**
 * Tes Task 3 (PR 3): kebocoran endpoint publik, field internal, visibilitas pengguna login, kode katalog. Berjalan di rumahpilah_test.
 * Jalankan: pnpm test:knowledge
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { EVENT_LISTENER_METADATA } from '@nestjs/event-emitter/dist/constants';
import { plainToInstance } from 'class-transformer';
import { CATALOG_REFERENCE_RENAMED } from '../waste-catalog/waste-catalog.service';
import { validate } from 'class-validator';
import { CreateArticleDto } from './dto/create-article.dto';
import { Prisma } from '@green-community/database';
import type { AuthUser } from '@green-community/types';
import type { PrismaService } from '../prisma/prisma.service';
import { MediaService } from '../media/media.service';
import { WasteCatalogService } from '../waste-catalog/waste-catalog.service';
import { authUser, cleanupFixtures, createTestPrisma, fakeConfig, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { KnowledgeHubService } from './knowledge-hub.service';

let prisma: PrismaService;
let service: KnowledgeHubService;
let adminActor: AuthUser;
const articleIds: string[] = [];
const itemIds: string[] = [];
const TOKEN = `xyz${randomUUID().slice(0, 6)}`; // kata unik agar pencarian hanya mengenai data uji ini

async function article(
  over: {
    kind?: string;
    visibility?: string;
    status?: string;
    komunitasId?: string | null;
    title?: string;
    codes?: string[];
    tag?: string;
    authorId?: string | null;
  } = {}
) {
  const slug = `uji-pengetahuan-${randomUUID().slice(0, 8)}`;
  const a = await prisma.knowledgeArticle.create({
    data: {
      title: over.title ?? `Judul ${TOKEN} ${slug}`,
      slug,
      body: `isi ${TOKEN}`,
      searchText: `${over.title ?? 'judul'} ${TOKEN} ${slug}`.toLowerCase(),
      kind: (over.kind ?? 'ARTIKEL') as 'ARTIKEL',
      visibility: (over.visibility ?? 'PUBLIK') as 'PUBLIK',
      status: (over.status ?? 'TAYANG') as 'TAYANG',
      isPublished: (over.status ?? 'TAYANG') === 'TAYANG',
      komunitasId: over.komunitasId ?? null,
      authorId: over.authorId ?? null,
      tags: [over.tag ?? 'uji'],
      wasteCodes: { create: (over.codes ?? []).map((code) => ({ code })) }
    }
  });
  articleIds.push(a.id);
  return a;
}

describe('KnowledgeHubService (Task 3)', () => {
  before(async () => {
    prisma = await createTestPrisma();
    const media = new MediaService({ save: async () => ({ url: '', key: '' }) }, fakeConfig({ APP_PUBLIC_URL: 'http://localhost:3333' }));
    service = new KnowledgeHubService(prisma, media, new WasteCatalogService(prisma));
    adminActor = authUser((await makeUser(prisma)).id, [], 'SUPER_ADMIN');
  });
  after(async () => {
    await prisma.knowledgeArticle.deleteMany({ where: { id: { in: articleIds } } });
    await prisma.wasteCatalogItem.deleteMany({ where: { id: { in: itemIds } } });
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  it('endpoint_publik_tidak_membocorkan_draft_arsip_atau_khusus_anggota', async () => {
    const tayang = await article({ title: `Tayang publik ${TOKEN}` });
    const draft = await article({ status: 'DRAFT' });
    const arsip = await article({ status: 'ARSIP' });
    const khusus = await article({ visibility: 'KHUSUS_ANGGOTA' });
    const khususDraft = await article({ visibility: 'KHUSUS_ANGGOTA', status: 'DRAFT' });

    // Daftar dan pencarian: hanya yang TAYANG + PUBLIK. includeUnpublished/status dari tamu diabaikan.
    for (const query of [
      { q: TOKEN },
      { search: TOKEN },
      { q: TOKEN, includeUnpublished: true },
      { q: TOKEN, status: 'DRAFT' as const },
      { q: TOKEN, kind: 'ARTIKEL' as const },
      { q: TOKEN, tag: 'uji' }
    ]) {
      const r = await service.publicList({ pageSize: 50, ...query });
      assert.deepEqual(
        r.items.map((i) => i.slug),
        [tayang.slug],
        `daftar tamu bocor untuk ${JSON.stringify(query)}`
      );
      assert.equal(r.total, 1);
    }
    // findBySlug tamu: draft, arsip, khusus anggota semuanya 404 (bukan 403).
    for (const a of [draft, arsip, khusus, khususDraft]) {
      await assert.rejects(service.publicFindBySlug(a.slug), NotFoundException);
    }
    assert.equal((await service.publicFindBySlug(tayang.slug)).slug, tayang.slug);
    // Kata yang hanya ada di konten tidak-publik tidak menemukan apa pun.
    await prisma.knowledgeArticle.update({ where: { id: draft.id }, data: { searchText: 'rahasiadraftxx' } });
    assert.equal((await service.publicList({ q: 'rahasiadraftxx' })).total, 0);
  });

  it('tamu_tidak_menerima_field_internal', async () => {
    const code = `UJI-${randomUUID().slice(0, 6)}`;
    const item = await prisma.wasteCatalogItem.create({
      data: { sku: code, name: 'Botol uji', category: 'PLASTIK', uom: 'KG', currentPrice: 5200, komunitasId: null }
    });
    itemIds.push(item.id);
    const a = await article({ codes: [code] });
    const pub = await service.publicFindBySlug(a.slug);
    assert.deepEqual(Object.keys(pub).sort(), [
      'content',
      'coverImageUrl',
      'kind',
      'publishedAt',
      'slug',
      'summary',
      'tags',
      'title',
      'wasteTypes'
    ]);
    assert.deepEqual(pub.wasteTypes, [{ code, name: 'Botol uji' }], 'hanya kode dan nama; tanpa harga');
    const json = JSON.stringify(pub) + JSON.stringify((await service.publicList({ q: TOKEN, pageSize: 50 })).items);
    for (const forbidden of [
      a.id,
      '"id"',
      'komunitasId',
      'visibility',
      '"status"',
      'isPublished',
      'currentPrice',
      '5200',
      'searchText',
      'sortOrder'
    ]) {
      assert.ok(!json.includes(forbidden), `field internal bocor: ${forbidden}`);
    }
    assert.equal(pub.content.v, 1);
    assert.equal(pub.content.blocks[0].type, 'paragraph', 'konten lama (body) menjadi blok paragraf di memori');
  });

  it('pengguna_login_hanya_membaca_yang_tayang_dan_boleh_dibaca', async () => {
    const komA = await makeKomunitas(prisma);
    const komB = await makeKomunitas(prisma);
    const memberUser = await makeUser(prisma);
    const m = await makeMembership(prisma, memberUser.id, komA.id, 'ANGGOTA');
    const member = authUser(memberUser.id, [{ membershipId: m.id, komunitasId: komA.id, role: 'ANGGOTA' }]);
    const stranger = authUser((await makeUser(prisma)).id, []); // login tanpa keanggotaan
    const admin = authUser((await makeUser(prisma)).id, [], 'SUPER_ADMIN');

    const tag = `t${randomUUID().slice(0, 6)}`; // pembatas: hanya data uji ini
    const publik = await article({ tag });
    const khususPusat = await article({ visibility: 'KHUSUS_ANGGOTA', tag });
    const khususA = await article({ visibility: 'KHUSUS_ANGGOTA', komunitasId: komA.id, tag });
    const khususB = await article({ visibility: 'KHUSUS_ANGGOTA', komunitasId: komB.id, tag });
    const draft = await article({ status: 'DRAFT', tag });
    const arsip = await article({ status: 'ARSIP', tag });

    const slugs = async (u: typeof member) => (await service.list({ tag, pageSize: 50 }, u)).items.map((i) => i.slug).sort();
    assert.deepEqual(
      await slugs(member),
      [publik, khususPusat, khususA].map((a) => a.slug).sort(),
      'anggota: publik + khusus pusat + khusus komunitasnya'
    );
    assert.deepEqual(await slugs(stranger), [publik.slug], 'pengguna tanpa keanggotaan hanya melihat publik');
    // findBySlug: draft/arsip dan konten komunitas lain 404 untuk non-admin (sebelumnya draft bocor ke semua pengguna login).
    for (const a of [draft, arsip, khususB]) await assert.rejects(service.findBySlug(a.slug, member), NotFoundException);
    for (const a of [khususPusat, khususA, khususB]) await assert.rejects(service.findBySlug(a.slug, stranger), NotFoundException);
    // includeUnpublished hanya berlaku untuk admin.
    const asMember = await service.list({ tag, includeUnpublished: true, pageSize: 50 }, member);
    assert.ok(!asMember.items.some((i) => i.slug === draft.slug));
    const asAdmin = await service.list({ tag, includeUnpublished: true, pageSize: 50 }, admin);
    assert.ok(asAdmin.items.some((i) => i.slug === draft.slug) && asAdmin.items.some((i) => i.slug === arsip.slug));
    assert.equal((await service.findBySlug(draft.slug, admin)).slug, draft.slug, 'admin boleh pratinjau draft');
    // pageSize dibatasi.
    assert.ok((await service.list({ pageSize: 100 }, admin)).pageSize <= 50);
  });

  it('kode_katalog_cara_memilah_hanya_dari_panduan_tayang_yang_boleh_dibaca', async () => {
    const mk = async (sku: string) =>
      itemIds.push(
        (await prisma.wasteCatalogItem.create({ data: { sku, name: sku, category: 'PLASTIK', uom: 'KG', komunitasId: null } })).id
      );
    const base = randomUUID().slice(0, 5).toUpperCase();
    const [c1, c2, c3, c4] = [`G1-${base}`, `G2-${base}`, `G3-${base}`, `G4-${base}`];
    for (const c of [c1, c2, c3, c4]) await mk(c);
    await article({ kind: 'PANDUAN', codes: [c1] }); // publik tayang: tamu dan anggota
    await article({ kind: 'PANDUAN', visibility: 'KHUSUS_ANGGOTA', codes: [c2] }); // khusus anggota
    await article({ kind: 'PANDUAN', status: 'DRAFT', codes: [c3] }); // draft: tidak ada
    await article({ kind: 'ARTIKEL', codes: [c4] }); // bukan panduan: tidak ada
    const komunitas = await makeKomunitas(prisma);
    const mu = await makeUser(prisma);
    const mm = await makeMembership(prisma, mu.id, komunitas.id, 'ANGGOTA');
    const member = authUser(mu.id, [{ membershipId: mm.id, komunitasId: komunitas.id, role: 'ANGGOTA' }]);
    const stranger = authUser((await makeUser(prisma)).id, []);
    const mine = (r: { codes: string[] }) => r.codes.filter((c) => c.endsWith(base)).sort();
    assert.deepEqual(mine(await service.guideCodes(member)), [c1, c2].sort());
    assert.deepEqual(mine(await service.guideCodes(stranger)), [c1]);
    // Filter kode untuk tautan "Cara memilah": hanya Panduan yang boleh dibaca pengguna itu.
    const byCode = async (u: typeof member, code: string) =>
      (await service.list({ kind: 'PANDUAN', kode: code, pageSize: 50 }, u)).items.length;
    assert.equal(await byCode(member, c2), 1);
    assert.equal(await byCode(stranger, c2), 0, 'Panduan khusus anggota tidak muncul bagi pengguna tanpa keanggotaan');
    assert.equal((await service.publicList({ kind: 'PANDUAN', kode: c2 })).total, 0, 'tamu tidak melihatnya');
    assert.equal((await service.publicList({ kind: 'PANDUAN', kode: c1 })).total, 1);
  });

  it('media_milik_sistem_hanya_url_penyimpanan_folder_knowledge_hub', () => {
    const local = new MediaService({ save: async () => ({ url: '', key: '' }) }, fakeConfig({ APP_PUBLIC_URL: 'http://localhost:3333/' }));
    const base = 'http://localhost:3333/uploads/knowledge-hub/';
    assert.equal(local.isOwnMediaUrl(`${base}1700-abc-foto.png`, 'knowledge-hub'), true);
    assert.equal(
      local.isOwnMediaUrl(`${base}1700-abc-foto..final.png`, 'knowledge-hub'),
      true,
      'titik ganda di tengah nama berkas yang sah'
    );
    for (const bad of [
      'https://evil.example/uploads/knowledge-hub/a.png',
      'http://localhost:3333/uploads/avatars/a.png',
      `${base}../avatars/a.png`,
      `${base}a.png?x=1`,
      `${base}a.png#frag`,
      `${base}%2e%2e/a.png`,
      `${base}sub/a.png`,
      `${base}..`,
      `${base}.rahasia.png`,
      `${base}a b.png`,
      `${base}1700-abc-x.html`,
      `${base}1700-abc-x.svg`,
      `${base}1700-abc-tanpa-ekstensi`,
      base,
      'javascript:alert(1)'
    ]) {
      assert.equal(local.isOwnMediaUrl(bad, 'knowledge-hub'), false, bad);
    }
    const ftp = new MediaService(
      { save: async () => ({ url: '', key: '' }) },
      fakeConfig({ STORAGE_DRIVER: 'ftp', STATICS_PUBLIC_URL: 'https://statics.example.org' })
    );
    assert.equal(ftp.isOwnMediaUrl('https://statics.example.org/knowledge-hub/a.png', 'knowledge-hub'), true);
    assert.equal(ftp.isOwnMediaUrl('http://localhost:3333/uploads/knowledge-hub/a.png', 'knowledge-hub'), false);
    const unset = new MediaService({ save: async () => ({ url: '', key: '' }) }, fakeConfig({ STORAGE_DRIVER: 'ftp' }));
    assert.equal(
      unset.isOwnMediaUrl('/knowledge-hub/a.png', 'knowledge-hub'),
      false,
      'FTP tanpa STATICS_PUBLIC_URL: tidak ada gambar yang dianggap milik sistem'
    );
  });

  it('penulis_menolak_blok_berbahaya_lewat_service_dan_menyimpan_konten_yang_dibangun_ulang', async () => {
    const own = 'http://localhost:3333/uploads/knowledge-hub/1700-abc-foto.png';
    const bad = (blocks: unknown[]) => service.create({ title: `Tulis ${TOKEN}`, content: { v: 1, blocks } }, adminActor);
    await assert.rejects(bad([{ type: 'link', url: 'javascript:alert(1)', label: 'x' }]), /http atau https/);
    await assert.rejects(bad([{ type: 'image', url: 'https://evil.example/x.png', alt: 'x' }]), /media sistem/);
    await assert.rejects(bad([{ type: 'image', url: own, alt: '' }]), /teks alternatif wajib diisi/);
    await assert.rejects(bad([{ type: 'embed', src: 'x' }]), /jenis blok tidak dikenal/);
    assert.equal(
      await prisma.knowledgeArticle.count({ where: { title: `Tulis ${TOKEN}` } }),
      0,
      'tidak ada baris tertulis untuk konten ditolak'
    );

    const created = await service.create(
      {
        title: `Judul Blok ${TOKEN}`,
        kind: 'PANDUAN',
        visibility: 'PUBLIK',
        status: 'TAYANG',
        tags: ['uji'],
        content: {
          v: 1,
          blocks: [
            { type: 'heading', level: 2, text: 'Mulai', onclick: 'x' },
            { type: 'steps', items: ['Cuci botol', 'Lepas tutup'] },
            { type: 'image', url: own, alt: 'Foto botol', caption: 'Contoh', style: 'x' }
          ]
        }
      },
      adminActor
    );
    articleIds.push(created.id);
    const row = await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id: created.id } });
    assert.deepEqual(row.content, {
      v: 1,
      blocks: [
        { type: 'heading', level: 2, text: 'Mulai' },
        { type: 'steps', items: ['Cuci botol', 'Lepas tutup'] },
        { type: 'image', url: own, alt: 'Foto botol', caption: 'Contoh' }
      ]
    });
    assert.ok(row.body.includes('Cuci botol'), 'body diturunkan dari teks blok agar klien lama tetap terbaca');
    assert.ok(row.searchText.includes('lepas tutup') && row.searchText.includes('foto botol'));
    // Tamu menerima persis blok yang sudah dibersihkan.
    const pub = await service.publicFindBySlug(row.slug);
    assert.equal(pub.content.blocks.length, 3);
    // Sunting dengan konten berbahaya ditolak dan isi lama tidak berubah.
    await assert.rejects(
      service.update(created.id, { content: { v: 1, blocks: [{ type: 'link', url: 'data:text/html,x', label: 'x' }] } }, adminActor),
      /http atau https/
    );
    assert.equal((await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id: created.id } })).searchText, row.searchText);
  });

  it('konten_lama_body_tetap_terbaca_dan_baru_menjadi_json_saat_disimpan_dengan_konten', async () => {
    const legacy = await article({ title: `Lama ${TOKEN}` });
    await prisma.knowledgeArticle.update({
      where: { id: legacy.id },
      data: { body: 'Paragraf satu.\n\nParagraf dua.', content: Prisma.DbNull }
    });
    const pub = await service.publicFindBySlug(legacy.slug);
    assert.deepEqual(
      pub.content.blocks.map((b) => b.type === 'paragraph' && b.text),
      ['Paragraf satu.', 'Paragraf dua.']
    );
    const before = await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id: legacy.id } });
    assert.equal(before.content, null, 'membaca tidak mengubah baris: content tetap kosong');
    await service.update(legacy.id, { content: { v: 1, blocks: pub.content.blocks } }, adminActor);
    const after = await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id: legacy.id } });
    assert.ok(after.content, 'content terisi saat disimpan dari editor');
    assert.ok(after.body.includes('Paragraf satu.'), 'isi tidak hilang');
  });

  it('tulis_menyelaraskan_status_dan_isPublished_menolak_kode_tak_dikenal_dan_menghitung_ulang_pencarian', async () => {
    await assert.rejects(
      service.create({ title: `Tes ${TOKEN}`, body: 'x', wasteCodes: ['TIDAK-ADA-99'] }, adminActor),
      /Kode katalog tidak dikenal/
    );
    await assert.rejects(service.create({ title: `Tes ${TOKEN}` }, adminActor), /Isi konten wajib diisi/);
    const created = await service.create({ title: `Judul Awal ${TOKEN}`, body: 'isi awal', tags: ['a'] }, adminActor);
    articleIds.push(created.id);
    assert.equal(created.status, 'DRAFT');
    assert.equal(created.isPublished, false);
    const live = await service.setStatus(created.id, { status: 'TAYANG' }, adminActor);
    assert.equal(live.isPublished, true);
    assert.ok(live.publishedAt);
    const archived = await service.setStatus(created.id, { status: 'ARSIP' }, adminActor);
    assert.equal(archived.isPublished, false);
    const updated = await service.update(created.id, { title: `Judul Baru ${TOKEN}`, summary: 'ringkasankhas' }, adminActor);
    const row = await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id: created.id } });
    assert.ok(row.searchText.includes('judul baru') && row.searchText.includes('ringkasankhas') && row.searchText.includes('isi awal'));
    assert.equal(updated.body, 'isi awal', 'body lama tidak berubah');
  });

  // ===================== PR3-FIX Task 1: DTO, URL gambar, race slug =====================

  it('judul_kosong_atau_hanya_spasi_ditolak_saat_membuat_dan_menyunting', async () => {
    for (const title of ['', '   ', '\t\n ']) {
      await assert.rejects(service.create({ title, body: 'isi' }, adminActor), /Judul wajib diisi/, JSON.stringify(title));
    }
    const ok = await service.create({ title: `Judul sah ${TOKEN}`, body: 'isi' }, adminActor);
    articleIds.push(ok.id);
    for (const title of ['', '   ']) {
      await assert.rejects(service.update(ok.id, { title }, adminActor), /Judul wajib diisi/, JSON.stringify(title));
    }
    assert.equal(
      (await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id: ok.id } })).title,
      `Judul sah ${TOKEN}`,
      'judul lama utuh'
    );
  });

  it('dto_menolak_judul_kosong_dan_url_gambar_bukan_teks', async () => {
    const check = async (plain: object) => validate(plainToInstance(CreateArticleDto, plain));
    assert.ok((await check({ title: '', body: 'x' })).some((e) => e.property === 'title'));
    assert.ok(
      (await check({ title: '   ', body: 'x' })).some((e) => e.property === 'title'),
      'spasi saja ditolak (dipangkas dulu)'
    );
    assert.equal((await check({ title: ' Judul ', body: 'x' })).length, 0);
    assert.ok(
      (await check({ title: 'x', body: 'x', coverImageUrl: 'a'.repeat(600) })).some((e) => e.property === 'coverImageUrl'),
      'url terlalu panjang'
    );
    assert.ok(
      (await check({ title: 'x', body: 'x', imageUrls: Array(21).fill('a') })).some((e) => e.property === 'imageUrls'),
      'maks 20 gambar'
    );
  });

  it('gambar_sampul_dan_daftar_gambar_hanya_media_milik_sistem', async () => {
    const own = 'http://localhost:3333/uploads/knowledge-hub/1700-abc-foto.png';
    const ext = 'https://evil.example/x.png';
    await assert.rejects(service.create({ title: `Sampul ${TOKEN}`, body: 'x', coverImageUrl: ext }, adminActor), /media sistem/);
    await assert.rejects(
      service.create({ title: `Sampul ${TOKEN}`, body: 'x', coverImageUrl: 'javascript:alert(1)' }, adminActor),
      /media sistem/
    );
    await assert.rejects(service.create({ title: `Sampul ${TOKEN}`, body: 'x', imageUrls: [own, ext] }, adminActor), /media sistem/);
    assert.equal(await prisma.knowledgeArticle.count({ where: { title: `Sampul ${TOKEN}` } }), 0, 'tidak ada baris untuk gambar ditolak');
    const created = await service.create({ title: `Sampul sah ${TOKEN}`, body: 'x', coverImageUrl: own, imageUrls: [own] }, adminActor);
    articleIds.push(created.id);
    assert.equal(created.coverImageUrl, own);
    await assert.rejects(service.update(created.id, { coverImageUrl: ext }, adminActor), /media sistem/);
    await assert.rejects(service.update(created.id, { imageUrls: [ext] }, adminActor), /media sistem/);
    assert.equal((await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id: created.id } })).coverImageUrl, own, 'sampul lama utuh');
    const cleared = await service.update(created.id, { coverImageUrl: '' }, adminActor);
    assert.equal(cleared.coverImageUrl, null, 'string kosong melepas sampul');
  });

  it('sampul_dan_daftar_gambar_null_tidak_membuat_galat_500', async () => {
    const own = 'http://localhost:3333/uploads/knowledge-hub/1700-abc-foto.png';
    const created = await service.create({ title: `Null ${TOKEN}`, body: 'x', coverImageUrl: own, imageUrls: [own] }, adminActor);
    articleIds.push(created.id);
    const cleared = await service.update(created.id, { coverImageUrl: null, imageUrls: null } as never, adminActor);
    assert.equal(cleared.coverImageUrl, null, 'null melepas sampul seperti sebelum perbaikan');
    const row = await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id: created.id } });
    assert.deepEqual(row.imageUrls, [own], 'imageUrls null = tidak diubah');
    const made = await service.create(
      { title: `Null baru ${TOKEN}`, body: 'x', coverImageUrl: null, imageUrls: null } as never,
      adminActor
    );
    articleIds.push(made.id);
    assert.equal(made.coverImageUrl, null);
  });

  it('judul_sama_dibuat_bersamaan_semuanya_berhasil_dengan_slug_berbeda', async () => {
    const title = `Balapan slug ${TOKEN}`;
    const results = await Promise.all(Array.from({ length: 8 }, () => service.create({ title, body: 'x' }, adminActor)));
    for (const r of results) articleIds.push(r.id);
    const slugs = results.map((r) => r.slug);
    assert.equal(new Set(slugs).size, 8, `slug harus unik: ${slugs.join(',')}`);
    assert.ok(slugs.every((s) => s.startsWith('balapan-slug-')));
  });

  it('B10_judul_yang_slugnya_bentrok_rute_statis_mendapat_akhiran', async () => {
    const first = await service.create({ title: 'Guide Codes', body: 'isi panduan' }, adminActor);
    articleIds.push(first.id);
    assert.notEqual(first.slug, 'guide-codes', 'slug tidak boleh bentrok dengan GET /knowledge-hub/articles/guide-codes');
    assert.match(first.slug, /^guide-codes-\d+$/, first.slug);

    const second = await service.create({ title: '  guide-codes  ', body: 'isi kedua' }, adminActor);
    articleIds.push(second.id);
    assert.notEqual(second.slug, 'guide-codes');
    assert.notEqual(second.slug, first.slug);
    assert.match(second.slug, /^guide-codes-\d+$/, second.slug);
  });

  // ===================== PR3-FIX Task 3: bentuk daftar dan akses Anggota =====================

  const LEAN_PUBLIC_KEYS = ['coverImageUrl', 'excerpt', 'kind', 'publishedAt', 'slug', 'summary', 'tags', 'title', 'wasteTypes'];
  const DETAIL_PUBLIC_KEYS = ['content', 'coverImageUrl', 'kind', 'publishedAt', 'slug', 'summary', 'tags', 'title', 'wasteTypes'];
  const LONG_MARK = 'ISIPANJANGRAHASIA';

  async function longArticle(over: Parameters<typeof article>[0] = {}) {
    const a = await article(over);
    const long = `${'kalimat awal. '.repeat(30)}${LONG_MARK}`; // > 140 karakter: penanda ada setelah potongan
    await prisma.knowledgeArticle.update({
      where: { id: a.id },
      data: {
        body: long,
        content: { v: 1, blocks: [{ type: 'paragraph', text: long }] },
        imageUrls: ['http://localhost:3333/uploads/knowledge-hub/1-a-x.png']
      }
    });
    return a;
  }

  it('daftar_tamu_ringan_tanpa_konten_penuh_kecuali_FAQ', async () => {
    const tag = `r${randomUUID().slice(0, 6)}`;
    const art = await longArticle({ tag });
    const faq = await longArticle({ tag, kind: 'FAQ' });
    const list = await service.publicList({ tag, kind: 'ARTIKEL', pageSize: 50 });
    assert.equal(list.items.length, 1);
    assert.deepEqual(Object.keys(list.items[0]).sort(), LEAN_PUBLIC_KEYS, 'daftar tamu: tanpa content/body');
    assert.ok(list.items[0].excerpt.length > 0 && list.items[0].excerpt.length <= 143, 'excerpt dipotong');
    assert.ok(!JSON.stringify(list).includes(LONG_MARK), 'isi penuh tidak ikut terkirim di daftar');
    const mixed = await service.publicList({ tag, pageSize: 50 });
    assert.ok(
      mixed.items.every((i) => !('content' in i)),
      'Semua jenis: tanpa content'
    );
    // FAQ: jawaban = isi, jadi ikut (akordeon FAQ tidak memanggil detail satu per satu).
    const faqList = await service.publicList({ tag, kind: 'FAQ', pageSize: 50 });
    assert.deepEqual(Object.keys(faqList.items[0]).sort(), [...LEAN_PUBLIC_KEYS, 'content'].sort());
    // Detail tetap penuh.
    assert.deepEqual(Object.keys(await service.publicFindBySlug(art.slug)).sort(), DETAIL_PUBLIC_KEYS);
    void faq;
  });

  it('anggota_menerima_bentuk_publik_tanpa_baris_penuh_dan_admin_menerima_bentuk_admin', async () => {
    const komA = await makeKomunitas(prisma);
    const mu = await makeUser(prisma);
    const m = await makeMembership(prisma, mu.id, komA.id, 'ANGGOTA');
    const member = authUser(mu.id, [{ membershipId: m.id, komunitasId: komA.id, role: 'ANGGOTA' }]);
    const admin = authUser((await makeUser(prisma)).id, [], 'SUPER_ADMIN');
    const tag = `m${randomUUID().slice(0, 6)}`;
    const khusus = await longArticle({ visibility: 'KHUSUS_ANGGOTA', komunitasId: komA.id, tag });
    const draft = await longArticle({ status: 'DRAFT', tag });

    const memberList = await service.list({ tag, pageSize: 50 }, member);
    assert.deepEqual(
      memberList.items.map((i) => i.slug),
      [khusus.slug],
      'tanpa DRAFT/ARSIP'
    );
    // Keputusan tim No. 86: pengguna yang sudah masuk menerima `visibility` agar konten khusus anggota diberi label (API publik tamu tetap tanpa `visibility`).
    assert.deepEqual(
      Object.keys(memberList.items[0]).sort(),
      [...LEAN_PUBLIC_KEYS, 'visibility', 'authorName', 'isPusat'].sort(),
      'daftar anggota: bentuk ringan + visibility + authorName'
    );
    assert.equal((memberList.items[0] as { visibility?: string }).visibility, 'KHUSUS_ANGGOTA');
    const memberDetail = await service.findBySlug(khusus.slug, member);
    assert.deepEqual(
      Object.keys(memberDetail).sort(),
      [...DETAIL_PUBLIC_KEYS, 'visibility', 'authorName', 'isPusat'].sort(),
      'detail anggota: bentuk publik + visibility + authorName'
    );
    assert.equal((memberDetail as { visibility?: string }).visibility, 'KHUSUS_ANGGOTA');
    const json = JSON.stringify([memberList, memberDetail]);
    for (const forbidden of [
      khusus.id,
      'komunitasId',
      komA.id,
      '"status"',
      'isPublished',
      'searchText',
      'imageUrls',
      'sortOrder',
      '"body"',
      'createdAt',
      'updatedAt'
    ]) {
      assert.ok(!json.includes(forbidden), `bocor ke anggota: ${forbidden}`);
    }
    assert.ok(!(await service.list({ tag, includeUnpublished: true, pageSize: 50 }, member)).items.some((i) => i.slug === draft.slug));
    // Admin + includeUnpublished: ringan tetapi lengkap untuk kelola (tanpa isi, body, searchText, imageUrls).
    const adminList = await service.list({ tag, includeUnpublished: true, pageSize: 50 }, admin);
    const row = adminList.items.find((i) => i.slug === draft.slug) as unknown as Record<string, unknown>;
    assert.ok(row, 'admin melihat draft');
    for (const k of ['id', 'status', 'visibility', 'komunitasId', 'isPublished', 'updatedAt', 'createdAt', 'excerpt', 'wasteTypes'])
      assert.ok(k in row, `admin perlu ${k}`);
    for (const k of ['content', 'body', 'searchText', 'imageUrls']) assert.ok(!(k in row), `daftar admin tanpa ${k}`);
    assert.ok(!JSON.stringify(adminList).includes(LONG_MARK));
    // Detail admin tetap penuh (dipakai editor).
    const detail = (await service.findBySlug(draft.slug, admin)) as unknown as Record<string, unknown>;
    assert.ok('id' in detail && 'content' in detail && 'status' in detail);
    assert.ok(!('searchText' in detail));
  });

  // ===================== PR3-FIX Task 5: searchText ikut nama katalog =====================

  it('ganti_nama_katalog_acuan_memicu_peristiwa_dan_searchText_artikel_terkait_dihitung_ulang', async () => {
    const sku = `RN-${randomUUID().slice(0, 6).toUpperCase()}`;
    const item = await prisma.wasteCatalogItem.create({
      data: { sku, name: 'Namalamaxx', category: 'PLASTIK', uom: 'KG', currentPrice: 1000, komunitasId: null }
    });
    itemIds.push(item.id);
    const created = await service.create({ title: `Terkait katalog ${TOKEN}`, body: 'isi', wasteCodes: [sku] }, adminActor);
    articleIds.push(created.id);
    const searchText = async () => (await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id: created.id } })).searchText;
    assert.ok((await searchText()).includes('namalamaxx'));

    // 1) Katalog acuan mengganti nama -> mengirim peristiwa (komunitas lain / tanpa ganti nama -> tidak).
    const emitted: unknown[] = [];
    const emitter = new EventEmitter2();
    emitter.on(CATALOG_REFERENCE_RENAMED, (e) => emitted.push(e));
    const catalog = new WasteCatalogService(prisma, emitter);
    const admin = authUser((await makeUser(prisma)).id, [], 'SUPER_ADMIN');
    await catalog.update(item.id, { status: 'ACTIVE' } as never, admin);
    assert.equal(emitted.length, 0, 'tanpa ganti nama: tidak ada peristiwa');
    await catalog.update(item.id, { name: 'Namabaruxx' } as never, admin);
    assert.deepEqual(emitted, [{ sku }]);
    const komunitas = await makeKomunitas(prisma);
    const own = await prisma.wasteCatalogItem.create({
      data: { sku: `${sku}-K`, name: 'Milik komunitas', category: 'PLASTIK', uom: 'KG', komunitasId: komunitas.id }
    });
    itemIds.push(own.id);
    await catalog.update(own.id, { name: 'Milik komunitas 2', reason: 'Uji penamaan ulang' } as never, admin);
    assert.equal(emitted.length, 1, 'katalog komunitas tidak memengaruhi artikel (hanya katalog acuan)');

    // 2) Penerima peristiwa menghitung ulang searchText artikel yang memakai kode itu, dan terdaftar lewat @OnEvent.
    assert.ok((await searchText()).includes('namalamaxx'), 'sebelum dihitung ulang masih nama lama');
    await service.onCatalogReferenceRenamed({ sku });
    const after = await searchText();
    assert.ok(after.includes('namabaruxx') && !after.includes('namalamaxx'), after);
    assert.equal((await service.publicList({ q: 'namabaruxx', kind: 'ARTIKEL' })).total, 0, 'masih DRAFT: tidak muncul di publik');
    assert.ok(
      Reflect.getMetadata(EVENT_LISTENER_METADATA, KnowledgeHubService.prototype.onCatalogReferenceRenamed),
      'dipasang dengan @OnEvent'
    );
  });

  // ===================== PR3-FIX Task 2: pencarian =====================

  it('pencarian_tidak_meloloskan_wildcard_like_dan_garis_miring_terbalik', async () => {
    const tag = `w${randomUUID().slice(0, 6)}`;
    const a = await article({ tag, title: 'diskon 50% hari ini' });
    const b = await article({ tag, title: 'promo 500 rupiah' });
    const slugsFor = async (q: string) => (await service.publicList({ q, tag, pageSize: 50 })).items.map((i) => i.slug).sort();
    assert.deepEqual(await slugsFor('50%'), [a.slug], '% dicari apa adanya, bukan wildcard (500 tidak ikut)');
    assert.deepEqual(await slugsFor('%%'), [], '%% tidak mengembalikan semua');
    assert.deepEqual(await slugsFor('p_'), [], '_ dicari apa adanya (promo tidak ikut)');
    assert.deepEqual(await slugsFor('xy\\'), [], 'garis miring di ujung tidak membuat galat LIKE');
    assert.equal((await service.list({ q: '%%', tag, pageSize: 50 }, authUser((await makeUser(prisma)).id, []))).total, 0);
    assert.equal((await service.publicList({ q: 'promo 500', tag })).total, 1, 'pencarian biasa tetap bekerja');
    void b;
  });

  it('kueri_tanpa_kata_sah_tidak_mengembalikan_semua_hasil', async () => {
    const tag = `k${randomUUID().slice(0, 6)}`;
    await article({ tag });
    await article({ tag });
    const user = authUser((await makeUser(prisma)).id, []);
    assert.equal((await service.publicList({ tag, pageSize: 50 })).total, 2, 'tanpa kueri: semua');
    assert.equal((await service.publicList({ q: '', tag, pageSize: 50 })).total, 2, 'kueri kosong = tanpa kueri');
    assert.equal((await service.publicList({ q: '   ', tag, pageSize: 50 })).total, 2, 'kueri spasi = tanpa kueri');
    for (const q of ['a', 'x ', ' b', 'a b', 'z'.repeat(51)]) {
      const r = await service.publicList({ q, tag, pageSize: 50 });
      assert.equal(r.total, 0, `q=${JSON.stringify(q)} (tamu)`);
      assert.deepEqual(r.items, []);
      assert.equal((await service.list({ q, tag, pageSize: 50 }, user)).total, 0, `q=${JSON.stringify(q)} (login)`);
    }
    assert.equal((await service.publicList({ search: 'a', tag, pageSize: 50 })).total, 0, 'alias search sama');
  });

  it('anggota_menerima_authorName_tanpa_email_atau_id_penulis', async () => {
    const tag = `p${randomUUID().slice(0, 6)}`;
    const penulis = await makeUser(prisma);
    const dihapus = await makeUser(prisma);
    const dianonim = await makeUser(prisma);
    await prisma.user.update({ where: { id: dihapus.id }, data: { deletedAt: new Date() } });
    await prisma.user.update({ where: { id: dianonim.id }, data: { anonymizedAt: new Date() } });
    const aTerisi = await article({ tag, authorId: penulis.id });
    const aNull = await article({ tag });
    const aDihapus = await article({ tag, authorId: dihapus.id });
    const aAnonim = await article({ tag, authorId: dianonim.id });
    const user = authUser((await makeUser(prisma)).id, []);

    const list = await service.list({ tag, pageSize: 50 }, user);
    const by = (slug: string) => list.items.find((i) => i.slug === slug) as { authorName: string | null };
    assert.equal(by(aTerisi.slug).authorName, penulis.name);
    assert.equal((by(aTerisi.slug) as unknown as { isPusat: boolean }).isPusat, true, 'komunitasId null = pusat');
    assert.equal(by(aNull.slug).authorName, null, 'authorId null (konten pusat lama)');
    assert.equal(by(aDihapus.slug).authorName, null, 'penulis dihapus');
    assert.equal(by(aAnonim.slug).authorName, null, 'penulis dianonimkan');

    const detail = (await service.findBySlug(aTerisi.slug, user)) as unknown as { authorName: string | null };
    assert.equal(detail.authorName, penulis.name);
    assert.equal(((await service.findBySlug(aNull.slug, user)) as unknown as { authorName: string | null }).authorName, null);
    assert.equal(((await service.findBySlug(aDihapus.slug, user)) as unknown as { authorName: string | null }).authorName, null);

    const json = JSON.stringify(list) + JSON.stringify(detail);
    for (const forbidden of [penulis.email, penulis.id, 'authorId', '"email"']) {
      assert.ok(!json.includes(forbidden), `bocor ke anggota: ${forbidden}`);
    }
    // Tamu tidak menerima penulis sama sekali.
    const pub = JSON.stringify(await service.publicFindBySlug(aTerisi.slug)) + JSON.stringify((await service.publicList({ tag })).items);
    assert.ok(!pub.includes('authorName') && !pub.includes(penulis.name), 'tamu tidak menerima penulis');
  });
});
