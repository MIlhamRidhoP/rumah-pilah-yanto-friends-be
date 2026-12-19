import { Readable } from 'node:stream';
import { Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Client } from 'basic-ftp';
import type { StorageProvider } from './storage-provider.interface';

@Injectable()
export class FtpStorageProvider implements StorageProvider {
  private readonly logger = new Logger(FtpStorageProvider.name);
  private readonly host: string;
  private readonly port: number;
  private readonly user: string;
  private readonly password: string;
  private readonly publicBaseUrl: string;

  constructor(config: ConfigService) {
    this.host = config.get<string>('FTP_HOST')!;
    this.port = config.get<number>('FTP_PORT') ?? 21;
    this.user = config.get<string>('FTP_USER')!;
    this.password = config.get<string>('FTP_PASSWORD')!;
    this.publicBaseUrl = (config.get<string>('STATICS_PUBLIC_URL') ?? '').replace(/\/$/, '');
  }

  async save(buffer: Buffer, key: string): Promise<{ url: string; key: string }> {
    const lastSlash = key.lastIndexOf('/');
    const folder = lastSlash === -1 ? '' : key.slice(0, lastSlash);
    const filename = lastSlash === -1 ? key : key.slice(lastSlash + 1);

    try {
      await this.uploadOnce(buffer, folder, filename);
    } catch (firstError) {
      this.logger.warn(`FTP upload failed, retrying once: ${(firstError as Error).message}`);
      try {
        await this.uploadOnce(buffer, folder, filename);
      } catch (secondError) {
        this.logger.error(`FTP upload failed after retry (host=${this.host}): ${(secondError as Error).message}`);
        throw new InternalServerErrorException('Gagal mengunggah file, coba lagi');
      }
    }

    return { url: `${this.publicBaseUrl}/${key}`, key };
  }

  async delete(key: string): Promise<void> {
    const client = new Client(15000);
    try {
      await client.access({ host: this.host, port: this.port, user: this.user, password: this.password, secure: false });
      await client.remove(key, true);
    } finally {
      client.close();
    }
  }

  private async uploadOnce(buffer: Buffer, folder: string, filename: string): Promise<void> {
    const client = new Client(15000);
    try {
      await client.access({ host: this.host, port: this.port, user: this.user, password: this.password, secure: false });
      if (folder) {
        await client.ensureDir(folder);
      }
      await client.uploadFrom(Readable.from(buffer), filename);
    } finally {
      client.close();
    }
  }
}
