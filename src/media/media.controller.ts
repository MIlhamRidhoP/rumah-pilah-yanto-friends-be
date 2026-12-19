import { BadRequestException, Body, Controller, ForbiddenException, Post, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { isNonaktifTotal, JwtAuthGuard, PESAN_ANGGOTA_NONAKTIF } from '../common/guards/jwt-auth.guard';
import { MEDIA_UPLOAD_THROTTLE, trackerUnggahPengguna } from './media-throttle';
import { UploadMediaDto } from './dto/upload-media.dto';
import { MAX_UPLOAD_BYTES, MediaService } from './media.service';

@UseGuards(JwtAuthGuard, ThrottlerGuard)
@Controller('media')
export class MediaController {
  constructor(private readonly mediaService: MediaService) {}

  @Post('upload')
  @Throttle({ default: { ...MEDIA_UPLOAD_THROTTLE, getTracker: trackerUnggahPengguna } })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_UPLOAD_BYTES } }))
  upload(@UploadedFile() file: Express.Multer.File, @Body() dto: UploadMediaDto, @CurrentUser() user: AuthUser) {
    if (!file) throw new BadRequestException('File wajib diunggah');
    const folder = dto.folder ?? 'misc';
    // Anggota nonaktif total hanya boleh mengunggah foto profil (pengecualian sengaja di jwt-auth.guard.ts); folder lain = tulis, ditolak.
    // Dicek di sini karena `folder` ada di body multipart yang baru terbaca setelah guard.
    if (folder !== 'avatars' && isNonaktifTotal(user)) {
      throw new ForbiddenException({ message: PESAN_ANGGOTA_NONAKTIF, data: { code: 'MEMBERSHIP_INACTIVE' } });
    }
    // PDF Ilham 7 (F3): gambar Pengetahuan dapat diunggah Pengurus komunitas atau admin global.
    if (folder === 'knowledge-hub' && !user.globalRole && !user.memberships.some((m) => m.role === 'PENGURUS')) {
      throw new ForbiddenException('Hanya Pengurus atau Admin yang dapat mengunggah gambar Pengetahuan');
    }

    // Foto produk Pasar hanya diunggah Pengurus (komunitas mana pun) atau admin global; penulisan produk juga hanya Pengurus.
    if (folder === 'market-products' && !user.globalRole && !user.memberships.some((m) => m.role === 'PENGURUS')) {
      throw new ForbiddenException('Hanya Pengurus atau Admin yang dapat mengunggah foto produk');
    }

    // B8: foto profil komunitas hanya diunggah Pengurus atau admin global (pendaftaran publik lewat /komunitas/registration-photo).
    if (folder === 'community' && !user.globalRole && !user.memberships.some((m) => m.role === 'PENGURUS')) {
      throw new ForbiddenException('Hanya Pengurus atau Admin yang dapat mengunggah foto komunitas');
    }

    // Pengurus tahap 2: foto tanda terima Setoran Bank diunggah Petugas/Pengurus komunitas mana pun atau admin global.
    if (folder === 'cash-receipts' && !user.globalRole && !user.memberships.some((m) => m.role === 'PENGURUS' || m.role === 'PETUGAS')) {
      throw new ForbiddenException('Hanya Petugas, Pengurus, atau admin yang dapat mengunggah foto tanda terima');
    }

    // B8: folder lama (deposits, verification, misc / bawaan) dibatasi ke admin global saja.
    if ((folder === 'deposits' || folder === 'verification' || folder === 'misc') && !user.globalRole) {
      throw new ForbiddenException('Hanya admin yang dapat mengunggah ke folder ini');
    }

    // Every folder the app writes to (avatars, feed, misc) is image-only — reject anything
    // that is not a real image before it reaches storage.
    this.mediaService.assertValidImage(file);

    if (folder === 'avatars') {
      return this.mediaService.saveUpload(file, folder, user.id);
    }
    if (folder === 'feed') {
      if (!dto.entityId) throw new BadRequestException('entityId wajib diisi untuk folder feed');
      // B-6: komunitas yang keanggotaannya nonaktif = MEMBERSHIP_INACTIVE (bukan "entityId tidak sesuai").
      if (!user.globalRole && (user.inactiveMemberships ?? []).some((m) => m.komunitasId === dto.entityId)) {
        throw new ForbiddenException({ message: PESAN_ANGGOTA_NONAKTIF, data: { code: 'MEMBERSHIP_INACTIVE' } });
      }
      // K8: entityId hanya boleh id pengguna sendiri atau id komunitas yang diikutinya (aktif); admin global bebas.
      if (!user.globalRole && dto.entityId !== user.id && !user.memberships.some((m) => m.komunitasId === dto.entityId)) {
        throw new ForbiddenException('entityId tidak sesuai: gunakan id komunitas Anda');
      }
      const dateFolder = new Date().toISOString().slice(0, 10);
      return this.mediaService.saveUpload(file, folder, dto.entityId, dateFolder);
    }
    return this.mediaService.saveUpload(file, folder);
  }
}
