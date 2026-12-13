import { BadRequestException, Body, Controller, ForbiddenException, Post, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { UploadMediaDto } from './dto/upload-media.dto';
import { MAX_UPLOAD_BYTES, MediaService } from './media.service';

@UseGuards(JwtAuthGuard)
@Controller('media')
export class MediaController {
  constructor(private readonly mediaService: MediaService) {}

  @Post('upload')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_UPLOAD_BYTES } }))
  upload(@UploadedFile() file: Express.Multer.File, @Body() dto: UploadMediaDto, @CurrentUser() user: AuthUser) {
    if (!file) throw new BadRequestException('File wajib diunggah');
    const folder = dto.folder ?? 'misc';
    // PDF Ilham 7 (F3): gambar Pengetahuan dapat diunggah Pengurus komunitas atau admin global.
    if (folder === 'knowledge-hub' && !user.globalRole && !user.memberships.some((m) => m.role === 'PENGURUS')) {
      throw new ForbiddenException('Hanya Petugas atau admin yang dapat mengunggah gambar Pengetahuan');
    }

    // Foto produk Pasar hanya diunggah Pengurus (komunitas mana pun) atau admin global; penulisan produk juga hanya Pengurus.
    if (folder === 'market-products' && !user.globalRole && !user.memberships.some((m) => m.role === 'PENGURUS')) {
      throw new ForbiddenException('Hanya Petugas yang dapat mengunggah foto produk');
    }

    // B8: foto profil komunitas hanya diunggah Pengurus atau admin global (pendaftaran publik lewat /komunitas/registration-photo).
    if (folder === 'community' && !user.globalRole && !user.memberships.some((m) => m.role === 'PENGURUS')) {
      throw new ForbiddenException('Hanya Petugas atau admin yang dapat mengunggah foto komunitas');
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
      const dateFolder = new Date().toISOString().slice(0, 10);
      return this.mediaService.saveUpload(file, folder, dto.entityId, dateFolder);
    }
    return this.mediaService.saveUpload(file, folder);
  }
}
