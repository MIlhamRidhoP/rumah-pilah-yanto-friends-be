import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@green-community/database';
import { komunitasInRegion, regionScopeForActor } from '../common/admin-wilayah';
import { PENDING_OLDER_THAN_DAYS } from '../waste-transactions/waste-transactions-ringkasan.service';
import { ANOMALY_KINDS, ANOMALY_TINGKAT, AnomaliService, type AnomalyKind, type AnomalyTingkat } from '../komunitas/anomali.service';
import { PrismaService } from '../prisma/prisma.service';

/** Jumlah butir tertua per jenis. */
export const ACTION_QUEUE_ITEM_LIMIT = 5;

/**
 * Penukaran hadiah yang masuk antrean admin: cara penyerahan DIGITAL dan PARTNER. AMBIL_DI_KOMUNITAS diserahkan Pengurus
 * komunitas (`RewardsService.canProcess`); admin global secara teknis boleh, tetapi tidak dihitung di antrean admin.
 */
export const ACTION_QUEUE_REDEMPTION_METHODS = ['DIGITAL', 'PARTNER'] as const;

export interface ActionQueueItem {
  id: string;
  ringkasan: string;
  komunitasId: string | null;
  komunitasName: string | null;
  createdAt: Date;
}

export interface ActionQueueGroup {
  count: number;
  oldestAt: Date | null;
  countOlderThan48h: number;
  items: ActionQueueItem[];
}

/** Jenis kelompok pada daftar gabungan (GET /admin/action-queue/items). */
export const QUEUE_JENIS = ['ANOMALI', 'SETORAN_MENUNGGU', 'PENDAFTARAN_KOMUNITAS', 'PENUKARAN_HADIAH', 'MODERASI_FEED'] as const;
export type QueueJenis = (typeof QUEUE_JENIS)[number];
export const QUEUE_KEPARAHAN = ['TINGGI', 'SEDANG', 'RENDAH'] as const;
export const QUEUE_SORTS = ['umur', 'keparahan', 'komunitas'] as const;
export type QueueSort = (typeof QUEUE_SORTS)[number];
export const QUEUE_MAX_PAGE_SIZE = 100;
/** Batas baris per sumber saat menyusun daftar gabungan (anomali dihitung per komunitas; sisanya dibaca terlama dulu). */
export const QUEUE_SOURCE_CAP = 2000;
/** Jumlah komunitas yang diperiksa anomalinya bersamaan. */
const ANOMALY_CONCURRENCY = 4;

export interface QueueItem {
  /** Stabil dan unik di seluruh daftar. */
  id: string;
  jenis: QueueJenis;
  /** Hanya untuk jenis ANOMALI: kode aturan (ANOMALY_KINDS). */
  kind: AnomalyKind | null;
  keparahan: AnomalyTingkat;
  judul: string;
  komunitasId: string | null;
  komunitasName: string | null;
  umurJam: number;
  /** Id sumber: setoran/komunitas/penukaran/laporan, atau refId anomali (dipakai review-bulk bersama komunitasId dan kind). */
  refId: string;
  ringkasan: string;
  createdAt: string;
  data: Record<string, unknown>;
}

export interface QueueItemsQuery {
  jenis?: string;
  keparahan?: string;
  komunitasId?: string;
  q?: string;
  sort?: string;
  page?: number;
  pageSize?: number;
  /** Rentang anomali (YYYY-MM-DD WIB); bawaan 30 hari terakhir. */
  from?: string;
  to?: string;
}

const KIND_LABEL: Record<AnomalyKind, string> = {
  BERAT_TIDAK_LAZIM: 'Berat tidak lazim',
  SETORAN_GANDA: 'Setoran ganda',
  MENUNGGU_LAMA: 'Menunggu terlalu lama',
  KOREKSI_BERULANG: 'Koreksi berulang',
  SELISIH_KERTAS: 'Selisih kertas',
  PENARIKAN_DITOLAK: 'Penarikan ditolak',
  SELISIH_PENYELESAIAN: 'Selisih penyelesaian',
  KODE_TIDAK_DI_KATALOG: 'Kode tidak ada di katalog'
};
const JENIS_LABEL: Record<Exclude<QueueJenis, 'ANOMALI'>, string> = {
  SETORAN_MENUNGGU: 'Setoran menunggu verifikasi',
  PENDAFTARAN_KOMUNITAS: 'Pendaftaran komunitas',
  PENUKARAN_HADIAH: 'Penukaran hadiah',
  MODERASI_FEED: 'Laporan moderasi'
};
const KEPARAHAN_RANK: Record<AnomalyTingkat, number> = { TINGGI: 0, SEDANG: 1, RENDAH: 2 };

export interface ActionQueueResponse {
  setoranMenunggu: ActionQueueGroup;
  pendaftaranKomunitas: ActionQueueGroup;
  penukaranHadiah: ActionQueueGroup;
  moderasiFeed: ActionQueueGroup;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * Ringkasan antrean tindakan Admin (hanya membaca). Aksi tetap memakai endpoint asal tiap jenis.
 * Admin Wilayah: hanya komunitas sewilayah; REGIONAL_ADMIN tanpa regionScope 403 (butir 2).
 */
@Injectable()
export class AdminActionQueueService {
  private readonly anomali: AnomaliService;

  constructor(private readonly prisma: PrismaService) {
    // AnomaliService tanpa keadaan selain Prisma; dibuat langsung agar modul antrean tidak bergantung pada KomunitasModule.
    this.anomali = new AnomaliService(prisma);
  }

  async get(actorId: string, now = new Date()): Promise<ActionQueueResponse> {
    const region = await regionScopeForActor(this.prisma, actorId);
    const cutoff = new Date(now.getTime() - PENDING_OLDER_THAN_DAYS * 24 * 60 * 60 * 1000);
    const [setoranMenunggu, pendaftaranKomunitas, penukaranHadiah, moderasiFeed] = await Promise.all([
      this.setoran(region, cutoff),
      this.pendaftaran(region, cutoff),
      this.penukaran(region, cutoff),
      this.moderasi(region, cutoff)
    ]);
    return { setoranMenunggu, pendaftaranKomunitas, penukaranHadiah, moderasiFeed };
  }

  private async setoran(region: string | null, cutoff: Date): Promise<ActionQueueGroup> {
    // Sama dengan summary setoran: SUBMITTED, deletedAt null, "lama" = createdAt < 48 jam lalu.
    const where: Prisma.WasteTransactionWhereInput = {
      status: 'SUBMITTED',
      deletedAt: null,
      ...(region ? { komunitas: komunitasInRegion(region) } : {})
    };
    const [count, oldest, older, rows] = await Promise.all([
      this.prisma.wasteTransaction.count({ where }),
      this.prisma.wasteTransaction.aggregate({ where, _min: { createdAt: true } }),
      this.prisma.wasteTransaction.count({ where: { ...where, createdAt: { lt: cutoff } } }),
      this.prisma.wasteTransaction.findMany({
        where,
        orderBy: { createdAt: 'asc' },
        take: ACTION_QUEUE_ITEM_LIMIT,
        select: {
          id: true,
          createdAt: true,
          totalWeightKg: true,
          komunitas: { select: { id: true, name: true } },
          anggotaMembership: { select: { user: { select: { name: true } } } },
          petugasMembership: { select: { user: { select: { name: true } } } }
        }
      })
    ]);
    return {
      count,
      oldestAt: oldest._min.createdAt,
      countOlderThan48h: older,
      items: rows.map((r) => ({
        id: r.id,
        ringkasan: `${Number(r.totalWeightKg)} kg dari ${r.anggotaMembership?.user.name ?? r.petugasMembership.user.name}`,
        komunitasId: r.komunitas.id,
        komunitasName: r.komunitas.name,
        createdAt: r.createdAt
      }))
    };
  }

  private async pendaftaran(region: string | null, cutoff: Date): Promise<ActionQueueGroup> {
    // Sama dengan penghitung nav admin (DashboardService.getKpis): PENDING + REVIEW, belum dihapus.
    const where: Prisma.KomunitasWhereInput = {
      deletedAt: null,
      verificationStatus: { in: ['PENDING', 'REVIEW'] },
      ...(region ? komunitasInRegion(region) : {})
    };
    const [count, oldest, older, rows] = await Promise.all([
      this.prisma.komunitas.count({ where }),
      this.prisma.komunitas.aggregate({ where, _min: { createdAt: true } }),
      this.prisma.komunitas.count({ where: { ...where, createdAt: { lt: cutoff } } }),
      this.prisma.komunitas.findMany({
        where,
        orderBy: { createdAt: 'asc' },
        take: ACTION_QUEUE_ITEM_LIMIT,
        select: { id: true, name: true, kecamatan: true, createdAt: true }
      })
    ]);
    return {
      count,
      oldestAt: oldest._min.createdAt,
      countOlderThan48h: older,
      items: rows.map((r) => ({
        id: r.id,
        ringkasan: `${r.name}, ${r.kecamatan}`,
        komunitasId: r.id,
        komunitasName: r.name,
        createdAt: r.createdAt
      }))
    };
  }

  private async penukaran(region: string | null, cutoff: Date): Promise<ActionQueueGroup> {
    const where: Prisma.RewardRedemptionWhereInput = {
      status: 'PENDING',
      reward: { fulfillmentMethod: { in: [...ACTION_QUEUE_REDEMPTION_METHODS] } },
      ...(region ? { membership: { komunitas: komunitasInRegion(region) } } : {})
    };
    const [count, oldest, older, rows] = await Promise.all([
      this.prisma.rewardRedemption.count({ where }),
      this.prisma.rewardRedemption.aggregate({ where, _min: { redeemedAt: true } }),
      this.prisma.rewardRedemption.count({ where: { ...where, redeemedAt: { lt: cutoff } } }),
      this.prisma.rewardRedemption.findMany({
        where,
        orderBy: { redeemedAt: 'asc' },
        take: ACTION_QUEUE_ITEM_LIMIT,
        select: {
          id: true,
          redeemedAt: true,
          pointsSpent: true,
          reward: { select: { name: true } },
          membership: { select: { user: { select: { name: true } }, komunitas: { select: { id: true, name: true } } } }
        }
      })
    ]);
    return {
      count,
      oldestAt: oldest._min.redeemedAt,
      countOlderThan48h: older,
      items: rows.map((r) => ({
        id: r.id,
        ringkasan: `${r.reward.name} (${r.pointsSpent} poin) untuk ${r.membership.user.name}`,
        komunitasId: r.membership.komunitas.id,
        komunitasName: r.membership.komunitas.name,
        createdAt: r.redeemedAt
      }))
    };
  }

  /**
   * Antrean laporan PENDING. ModerationQueueItem tidak punya komunitasId: diturunkan dari target (post, komentar, ulasan).
   * Konsisten dengan ModerationService.listQueue: Admin Wilayah melihat laporan atas target sewilayah DAN postingan global
   * (komunitasId null, juga komentarnya). Target yang sudah tidak ada hanya tampil untuk Super Admin (tanpa komunitas).
   * Antrean PENDING dimuat utuh (kecil) lalu diselesaikan dengan 3 kueri `in`, tanpa N+1.
   */
  private async moderasi(region: string | null, cutoff: Date): Promise<ActionQueueGroup> {
    const scoped = await this.moderasiScoped(region);
    return {
      count: scoped.length,
      oldestAt: scoped[0]?.p.createdAt ?? null,
      countOlderThan48h: scoped.filter(({ p }) => p.createdAt < cutoff).length,
      items: scoped.slice(0, ACTION_QUEUE_ITEM_LIMIT).map(({ p, i }) => this.moderasiItem(p, i))
    };
  }

  private moderasiItem(
    p: { id: string; targetType: string; reportReason: string; createdAt: Date },
    i: { komunitas: { id: string; name: string } | null; text: string } | undefined
  ): ActionQueueItem {
    const label: Record<string, string> = { POST: 'Postingan', COMMENT: 'Komentar', RATING: 'Ulasan' };
    return {
      id: p.id,
      ringkasan: `${label[p.targetType] ?? p.targetType}: ${i ? clip(i.text, 80) : clip(p.reportReason, 80)}`,
      komunitasId: i?.komunitas?.id ?? null,
      komunitasName: i?.komunitas?.name ?? null,
      createdAt: p.createdAt
    };
  }

  /** Laporan PENDING yang terlihat pembaca (urut terlama dulu), dengan info target. Dipakai ringkasan dan daftar gabungan. */
  private async moderasiScoped(region: string | null) {
    const pending = await this.prisma.moderationQueueItem.findMany({
      where: { status: 'PENDING' },
      orderBy: { createdAt: 'asc' },
      select: { id: true, targetType: true, targetId: true, reportReason: true, createdAt: true }
    });
    const ids = (t: string) => pending.filter((p) => p.targetType === t).map((p) => p.targetId);
    const [posts, comments, ratings] = await Promise.all([
      this.prisma.communityPost.findMany({
        where: { id: { in: ids('POST') } },
        select: { id: true, content: true, komunitas: { select: { id: true, name: true, kecamatan: true } } }
      }),
      this.prisma.postComment.findMany({
        where: { id: { in: ids('COMMENT') } },
        select: { id: true, content: true, post: { select: { komunitas: { select: { id: true, name: true, kecamatan: true } } } } }
      }),
      this.prisma.komunitasRating.findMany({
        where: { id: { in: ids('RATING') } },
        select: { id: true, comment: true, score: true, komunitas: { select: { id: true, name: true, kecamatan: true } } }
      })
    ]);
    type K = { id: string; name: string; kecamatan: string } | null;
    const info = new Map<string, { found: boolean; komunitas: K; text: string }>();
    for (const p of posts) info.set(`POST:${p.id}`, { found: true, komunitas: p.komunitas, text: p.content });
    for (const c of comments) info.set(`COMMENT:${c.id}`, { found: true, komunitas: c.post.komunitas, text: c.content });
    for (const r of ratings)
      info.set(`RATING:${r.id}`, { found: true, komunitas: r.komunitas, text: `Skor ${r.score}${r.comment ? ' - ' + r.comment : ''}` });

    return pending
      .map((p) => ({ p, i: info.get(`${p.targetType}:${p.targetId}`) }))
      .filter(({ i }) => {
        if (!region) return true;
        if (!i) return false;
        return !i.komunitas || i.komunitas.kecamatan.trim().toLowerCase() === region.toLowerCase();
      });
  }

  /**
   * Daftar gabungan berhalaman (hanya membaca): anomali lintas komunitas (belum ditinjau) + setoran menunggu + pendaftaran komunitas +
   * penukaran hadiah + laporan moderasi. Keparahan anomali dari ANOMALY_TINGKAT; jenis lain: lama (> batas antrean) SEDANG, baru RENDAH,
   * kecuali laporan moderasi lama TINGGI dan baru SEDANG. Admin Wilayah: hanya komunitas sewilayah; tanpa wilayah 403.
   * `jenis` menerima kelompok (QUEUE_JENIS) atau kode anomali (ANOMALY_KINDS). Hitungan `perKeparahan`/`perJenis` mengikuti filter
   * komunitasId/q tetapi TIDAK filter jenis/keparahan, supaya tab tetap menampilkan angka.
   */
  async items(actorId: string, query: QueueItemsQuery = {}, now = new Date()) {
    const region = await regionScopeForActor(this.prisma, actorId);
    const jenis = (query.jenis ?? '').trim();
    if (jenis && !(QUEUE_JENIS as readonly string[]).includes(jenis) && !(ANOMALY_KINDS as readonly string[]).includes(jenis)) {
      throw new BadRequestException(`jenis harus salah satu dari: ${[...QUEUE_JENIS, ...ANOMALY_KINDS].join(', ')}`);
    }
    const keparahan = (query.keparahan ?? '').trim().toUpperCase();
    if (keparahan && !(QUEUE_KEPARAHAN as readonly string[]).includes(keparahan)) {
      throw new BadRequestException(`keparahan harus salah satu dari: ${QUEUE_KEPARAHAN.join(', ')}`);
    }
    const sort = (query.sort ?? 'umur').trim() as QueueSort;
    if (!(QUEUE_SORTS as readonly string[]).includes(sort))
      throw new BadRequestException(`sort harus salah satu dari: ${QUEUE_SORTS.join(', ')}`);
    const page = query.page && query.page > 0 ? Math.floor(query.page) : 1;
    const pageSize = query.pageSize && query.pageSize > 0 ? Math.min(Math.floor(query.pageSize), QUEUE_MAX_PAGE_SIZE) : 20;
    const komunitasId = query.komunitasId?.trim() || undefined;
    if (komunitasId && region) {
      const k = await this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { kecamatan: true } });
      if (!k || k.kecamatan.trim().toLowerCase() !== region.toLowerCase())
        throw new ForbiddenException('Komunitas ini berada di luar wilayah tugas Anda.');
    }
    const cutoff = new Date(now.getTime() - PENDING_OLDER_THAN_DAYS * 24 * 60 * 60 * 1000);
    const ageH = (d: Date) => Math.max(0, Math.floor((now.getTime() - d.getTime()) / 3_600_000));
    const wantGroups = (g: QueueJenis) =>
      !jenis || jenis === g || (g === 'ANOMALI' && (ANOMALY_KINDS as readonly string[]).includes(jenis));

    // Semua sumber dimuat (kecuali yang jelas disaring jenis), lalu hitungan tab dihitung dari himpunan yang sudah difilter komunitas/q.
    const all: QueueItem[] = [];
    const [anomalies, setoran, pendaftaran, penukaran, moderasi] = await Promise.all([
      this.anomalyItems(region, komunitasId, query, ageH),
      this.setoranItems(region, komunitasId, cutoff, ageH),
      komunitasId ? Promise.resolve([] as QueueItem[]) : this.pendaftaranItems(region, cutoff, ageH),
      this.penukaranItems(region, komunitasId, cutoff, ageH),
      this.moderasiItems(region, komunitasId, cutoff, ageH)
    ]);
    all.push(...anomalies, ...setoran, ...pendaftaran, ...penukaran, ...moderasi);

    const q = (query.q ?? '').trim().toLowerCase();
    const afterQ = q ? all.filter((it) => [it.judul, it.ringkasan, it.komunitasName ?? ''].some((t) => t.toLowerCase().includes(q))) : all;

    const perKeparahan: Record<AnomalyTingkat, number> = { TINGGI: 0, SEDANG: 0, RENDAH: 0 };
    const perJenis: Record<QueueJenis, number> = {
      ANOMALI: 0,
      SETORAN_MENUNGGU: 0,
      PENDAFTARAN_KOMUNITAS: 0,
      PENUKARAN_HADIAH: 0,
      MODERASI_FEED: 0
    };
    const perKind = Object.fromEntries(ANOMALY_KINDS.map((k) => [k, 0])) as Record<AnomalyKind, number>;
    for (const it of afterQ) {
      perJenis[it.jenis]++;
      if (it.kind) perKind[it.kind]++;
      if (!jenis || it.jenis === jenis || it.kind === jenis) perKeparahan[it.keparahan]++;
    }

    const filtered = afterQ.filter(
      (it) => (!jenis || it.jenis === jenis || it.kind === jenis) && (!keparahan || it.keparahan === keparahan) && wantGroups(it.jenis)
    );
    filtered.sort((a, b) => {
      const byAge = b.umurJam - a.umurJam || a.id.localeCompare(b.id);
      if (sort === 'keparahan') return KEPARAHAN_RANK[a.keparahan] - KEPARAHAN_RANK[b.keparahan] || byAge;
      if (sort === 'komunitas') return (a.komunitasName ?? '').localeCompare(b.komunitasName ?? '', 'id') || byAge;
      return byAge;
    });
    return {
      items: filtered.slice((page - 1) * pageSize, page * pageSize),
      total: filtered.length,
      page,
      pageSize,
      perKeparahan,
      perJenis,
      perKind
    };
  }

  /** Anomali belum ditinjau semua komunitas yang dihitung (APPROVED, belum dihapus), beberapa komunitas sekaligus. */
  private async anomalyItems(
    region: string | null,
    komunitasId: string | undefined,
    query: QueueItemsQuery,
    ageH: (d: Date) => number
  ): Promise<QueueItem[]> {
    const ks = await this.prisma.komunitas.findMany({
      where: {
        deletedAt: null,
        verificationStatus: 'APPROVED',
        ...(komunitasId ? { id: komunitasId } : {}),
        ...(region ? komunitasInRegion(region) : {})
      },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
      take: QUEUE_SOURCE_CAP
    });
    const out: QueueItem[] = [];
    for (let i = 0; i < ks.length; i += ANOMALY_CONCURRENCY) {
      const chunk = ks.slice(i, i + ANOMALY_CONCURRENCY);
      const lists = await Promise.all(
        chunk.map((k) =>
          this.anomali
            .list(k.id, { from: query.from, to: query.to, status: 'open' })
            .then((l) => ({ k, l }))
            .catch((e: unknown) => {
              // Komunitas dihapus setelah daftar di atas diambil: lewati komunitas itu, jangan menggagalkan seluruh antrean.
              if (e instanceof NotFoundException) return null;
              throw e;
            })
        )
      );
      for (const hasil of lists) {
        if (!hasil) continue;
        const { k, l } = hasil;
        for (const a of l.items) {
          const at = new Date(a.occurredAt);
          const t = a.title as Record<string, unknown>;
          const who = typeof t.memberName === 'string' ? t.memberName : typeof t.recorderName === 'string' ? t.recorderName : null;
          const kg = typeof t.weightKg === 'number' ? ` · ${t.weightKg} kg` : '';
          out.push({
            id: `ANOMALI:${k.id}:${a.id}`,
            jenis: 'ANOMALI',
            kind: a.kind,
            keparahan: ANOMALY_TINGKAT[a.kind],
            judul: KIND_LABEL[a.kind],
            komunitasId: k.id,
            komunitasName: k.name,
            umurJam: ageH(at),
            refId: a.refId,
            ringkasan: `${KIND_LABEL[a.kind]}${who ? ` · ${who}` : ''}${kg}`,
            createdAt: a.occurredAt,
            data: { kind: a.kind, refType: a.refType, tingkat: a.tingkat, title: a.title }
          });
        }
      }
    }
    return out;
  }

  private async setoranItems(
    region: string | null,
    komunitasId: string | undefined,
    cutoff: Date,
    ageH: (d: Date) => number
  ): Promise<QueueItem[]> {
    const rows = await this.prisma.wasteTransaction.findMany({
      where: {
        status: 'SUBMITTED',
        deletedAt: null,
        ...(komunitasId ? { komunitasId } : {}),
        ...(region ? { komunitas: komunitasInRegion(region) } : {})
      },
      orderBy: { createdAt: 'asc' },
      take: QUEUE_SOURCE_CAP,
      select: {
        id: true,
        createdAt: true,
        totalWeightKg: true,
        totalValue: true,
        komunitas: { select: { id: true, name: true } },
        anggotaMembership: { select: { user: { select: { name: true } } } },
        petugasMembership: { select: { user: { select: { name: true } } } }
      }
    });
    return rows.map((r) => {
      const who = r.anggotaMembership?.user.name ?? r.petugasMembership.user.name;
      return {
        id: `SETORAN_MENUNGGU:${r.id}`,
        jenis: 'SETORAN_MENUNGGU' as const,
        kind: null,
        keparahan: r.createdAt < cutoff ? ('SEDANG' as const) : ('RENDAH' as const),
        judul: JENIS_LABEL.SETORAN_MENUNGGU,
        komunitasId: r.komunitas.id,
        komunitasName: r.komunitas.name,
        umurJam: ageH(r.createdAt),
        refId: r.id,
        ringkasan: `${Number(r.totalWeightKg)} kg dari ${who}`,
        createdAt: r.createdAt.toISOString(),
        data: { memberName: who, weightKg: Number(r.totalWeightKg), value: Number(r.totalValue) }
      };
    });
  }

  private async pendaftaranItems(region: string | null, cutoff: Date, ageH: (d: Date) => number): Promise<QueueItem[]> {
    const rows = await this.prisma.komunitas.findMany({
      where: { deletedAt: null, verificationStatus: { in: ['PENDING', 'REVIEW'] }, ...(region ? komunitasInRegion(region) : {}) },
      orderBy: { createdAt: 'asc' },
      take: QUEUE_SOURCE_CAP,
      select: {
        id: true,
        name: true,
        kecamatan: true,
        kelurahan: true,
        verificationStatus: true,
        createdAt: true,
        contactName: true,
        // L11: pendaftar = Pengurus pertama yang mendaftarkan komunitas (dipakai bila narahubung kosong).
        memberships: { where: { role: 'PENGURUS' }, orderBy: { joinedAt: 'asc' }, take: 1, select: { user: { select: { name: true } } } }
      }
    });
    return rows.map((r) => {
      const pendaftar = r.contactName?.trim() || r.memberships[0]?.user.name || null;
      return {
        id: `PENDAFTARAN_KOMUNITAS:${r.id}`,
        jenis: 'PENDAFTARAN_KOMUNITAS' as const,
        kind: null,
        keparahan: r.createdAt < cutoff ? ('SEDANG' as const) : ('RENDAH' as const),
        judul: JENIS_LABEL.PENDAFTARAN_KOMUNITAS,
        komunitasId: r.id,
        komunitasName: r.name,
        umurJam: ageH(r.createdAt),
        refId: r.id,
        ringkasan: `${r.name}, ${r.kecamatan}`,
        createdAt: r.createdAt.toISOString(),
        // `memberName` dibaca FE (kolom "Diajukan oleh") sama seperti jenis setoran.
        data: {
          kecamatan: r.kecamatan,
          kelurahan: r.kelurahan,
          status: r.verificationStatus,
          memberName: pendaftar,
          contactName: pendaftar
        }
      };
    });
  }

  private async penukaranItems(
    region: string | null,
    komunitasId: string | undefined,
    cutoff: Date,
    ageH: (d: Date) => number
  ): Promise<QueueItem[]> {
    const rows = await this.prisma.rewardRedemption.findMany({
      where: {
        status: 'PENDING',
        reward: { fulfillmentMethod: { in: [...ACTION_QUEUE_REDEMPTION_METHODS] } },
        ...(komunitasId || region
          ? { membership: { ...(komunitasId ? { komunitasId } : {}), ...(region ? { komunitas: komunitasInRegion(region) } : {}) } }
          : {})
      },
      orderBy: { redeemedAt: 'asc' },
      take: QUEUE_SOURCE_CAP,
      select: {
        id: true,
        redeemedAt: true,
        pointsSpent: true,
        reward: { select: { name: true, fulfillmentMethod: true } },
        membership: { select: { user: { select: { name: true } }, komunitas: { select: { id: true, name: true } } } }
      }
    });
    return rows.map((r) => ({
      id: `PENUKARAN_HADIAH:${r.id}`,
      jenis: 'PENUKARAN_HADIAH' as const,
      kind: null,
      keparahan: r.redeemedAt < cutoff ? ('SEDANG' as const) : ('RENDAH' as const),
      judul: JENIS_LABEL.PENUKARAN_HADIAH,
      komunitasId: r.membership.komunitas.id,
      komunitasName: r.membership.komunitas.name,
      umurJam: ageH(r.redeemedAt),
      refId: r.id,
      ringkasan: `${r.reward.name} (${r.pointsSpent} poin) untuk ${r.membership.user.name}`,
      createdAt: r.redeemedAt.toISOString(),
      data: {
        rewardName: r.reward.name,
        pointsSpent: r.pointsSpent,
        method: r.reward.fulfillmentMethod,
        memberName: r.membership.user.name
      }
    }));
  }

  private async moderasiItems(
    region: string | null,
    komunitasId: string | undefined,
    cutoff: Date,
    ageH: (d: Date) => number
  ): Promise<QueueItem[]> {
    const scoped = await this.moderasiScoped(region);
    return scoped
      .filter(({ i }) => !komunitasId || i?.komunitas?.id === komunitasId)
      .slice(0, QUEUE_SOURCE_CAP)
      .map(({ p, i }) => {
        const it = this.moderasiItem(p, i);
        return {
          id: `MODERASI_FEED:${p.id}`,
          jenis: 'MODERASI_FEED' as const,
          kind: null,
          keparahan: p.createdAt < cutoff ? ('TINGGI' as const) : ('SEDANG' as const),
          judul: JENIS_LABEL.MODERASI_FEED,
          komunitasId: it.komunitasId,
          komunitasName: it.komunitasName,
          umurJam: ageH(p.createdAt),
          refId: p.id,
          ringkasan: it.ringkasan,
          createdAt: p.createdAt.toISOString(),
          data: { targetType: p.targetType, reportReason: p.reportReason }
        };
      });
  }
}
