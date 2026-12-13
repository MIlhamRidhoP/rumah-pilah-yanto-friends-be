/**
 * UA16: teks jawaban diselaraskan dengan UI saat ini (Lapor Mandiri nonaktif, poin per kg untuk semua jenis, Kode Anggota/Scan QR,
 * status "Menunggu Verifikasi"). Skrip tidak menimpa baris yang sudah ada: FAQ lama di database diubah lewat Admin > Pengetahuan.
 *
 * Seed FAQ sebagai DATA (PR 3, P12 SEMENTARA): 10 pasang tanya-jawab yang sebelumnya hardcode di FE (`faq-panel.tsx`).
 * SKRIP MANUAL, idempoten per slug (tidak menimpa baris yang sudah ada), hanya MENAMBAH. Bawaan dry-run.
 *
 *   pnpm seed:knowledge-faq                                  # dry-run
 *   pnpm seed:knowledge-faq -- --apply --confirm-db=<nama>   # menulis; nama database harus sama dengan tujuan
 *
 * Boleh dijalankan pemilik di produksi sebagai langkah rilis (tanpa penjaga host lokal karena hanya menambah baris FAQ publik),
 * tetapi tetap memeriksa identitas server dan wajib `--confirm-db`.
 */
import { PrismaClient } from '@green-community/database';
import { buildSearchText } from '../src/knowledge-hub/knowledge-blocks';
import { resolveDatabaseUrl } from './lib/db-guard';

const FAQ: { question: string; answer: string }[] = [
  {
    "question": "Apa itu Rumah Pilah?",
    "answer": "Rumah Pilah adalah platform untuk anggota komunitas pengelolaan sampah. Anda bisa menyetor sampah terpilah, mengumpulkan poin, menukar poin, dan terhubung dengan komunitas hijau lainnya."
  },
  {
    "question": "Bagaimana cara menyetor sampah?",
    "answer": "Buka menu \"Setor Sampah\" di beranda, lalu bawa sampah yang sudah dipilah ke posko komunitas Anda. Petugas akan menimbang dan mencatat setoran Anda; tunjukkan Kode Anggota (QR) agar setoran tercatat atas nama Anda."
  },
  {
    "question": "Dari mana poin saya berasal?",
    "answer": "Poin didapat setiap kali setoran sampah Anda diverifikasi oleh petugas. Jumlah poin dihitung dari berat setoran (poin per kg, sama untuk semua jenis sampah) ditambah poin keaktifan setiap kali menyetor."
  },
  {
    "question": "Bagaimana cara menukar poin?",
    "answer": "Buka menu \"Tukar Poin\" di beranda untuk melihat saldo poin Anda dan menukarkannya dengan reward yang tersedia."
  },
  {
    "question": "Apa fungsi Kode Anggota (QR)?",
    "answer": "Kode Anggota berisi QR milik Anda. Tunjukkan saat menyetor di posko komunitas; petugas memindainya lewat Scan QR untuk mencatat setoran Anda dengan cepat dan akurat."
  },
  {
    "question": "Di mana saya bisa melihat riwayat setoran saya?",
    "answer": "Riwayat setoran dapat dilihat di bagian \"Setoran Terakhir\" pada beranda, atau tekan \"Lihat semua\" untuk daftar lengkap."
  },
  {
    "question": "Bisakah saya membatalkan atau mengedit laporan setoran?",
    "answer": "Setoran dicatat oleh petugas atau pengurus komunitas, bukan oleh anggota. Bila ada yang keliru (mis. berat atau jenis sampah), hubungi petugas di posko; petugas atau pengurus dapat mengoreksinya. Status setoran bisa dilihat di Riwayat (mis. \"Menunggu Verifikasi\" atau \"Terverifikasi\")."
  },
  {
    "question": "Apa itu Jelajah Komunitas?",
    "answer": "Jelajah Komunitas membantu Anda mencari dan mengenal komunitas pengelola sampah lain di sekitar Anda."
  },
  {
    "question": "Apa itu Badge Komunitas?",
    "answer": "Badge Komunitas adalah lambang tingkat komunitas Anda, dihitung dari total poin kolektif seluruh anggota dari setoran sampah yang sudah diverifikasi. Semakin aktif dan kompak komunitas menyetor, semakin tinggi tingkatnya."
  },
  {
    "question": "Apa bedanya Badge Anggota dan Badge Komunitas?",
    "answer": "Badge Anggota menunjukkan level Anda secara pribadi berdasarkan poin yang Anda kumpulkan sendiri. Badge Komunitas menunjukkan tingkat komunitas Anda secara keseluruhan, dihitung dari gabungan poin semua anggota di dalamnya."
  }
];

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const confirmDb = process.argv.find((a) => a.startsWith('--confirm-db='))?.slice('--confirm-db='.length);
  const raw = resolveDatabaseUrl();
  const url = new URL(raw);
  const prisma = new PrismaClient({ datasources: { db: { url: raw } } });
  try {
    const rows = await prisma.$queryRaw<{ db: string; port: string }[]>`select current_database() as db, current_setting('port') as port`;
    const expected = decodeURIComponent(url.pathname.replace('/', ''));
    if (rows[0].db !== expected) throw new Error(`Ditolak: server melaporkan database "${rows[0].db}", URL menyebut "${expected}".`);
    console.log(`Database tujuan: ${url.hostname}:${url.port || '5432'}/${rows[0].db}`);
    console.log(`Mode: ${apply ? 'APPLY (menambah baris yang belum ada)' : 'DRY-RUN (tidak menulis apa pun)'}`);
    if (apply && confirmDb !== rows[0].db) throw new Error(`Ditolak: --apply butuh --confirm-db=${rows[0].db}.`);

    let added = 0;
    for (const [i, item] of FAQ.entries()) {
      const slug = `faq-${String(i + 1).padStart(2, '0')}`;
      const exists = await prisma.knowledgeArticle.findUnique({ where: { slug }, select: { id: true } });
      if (exists) {
        console.log(`  lewati ${slug} (sudah ada)`);
        continue;
      }
      console.log(`  ${apply ? 'tambah' : 'akan menambah'} ${slug}: ${item.question}`);
      if (!apply) continue;
      const content = { v: 1 as const, blocks: [{ type: 'paragraph' as const, text: item.answer }] };
      await prisma.knowledgeArticle.create({
        data: {
          title: item.question,
          slug,
          body: item.answer,
          kind: 'FAQ',
          visibility: 'PUBLIK',
          status: 'TAYANG',
          isPublished: true,
          publishedAt: new Date(),
          sortOrder: i + 1,
          content,
          searchText: buildSearchText({ title: item.question, content, tags: ['faq'] }),
          tags: ['faq']
        }
      });
      added += 1;
    }
    console.log(apply ? `\nSelesai: ${added} FAQ ditambahkan.` : '\nDRY-RUN selesai: tidak ada yang ditulis.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
