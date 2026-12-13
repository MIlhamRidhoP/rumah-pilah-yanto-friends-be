import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { StorageProvider } from './storage-provider.interface';

@Injectable()
export class LocalStorageProvider implements StorageProvider {
  private readonly storageRoot: string;
  private readonly publicBaseUrl: string;

  constructor(private readonly config: ConfigService) {
    this.storageRoot = this.config.get<string>('STORAGE_ROOT') ?? join(process.cwd(), 'storage');
    const port = this.config.get<string>('API_PORT') ?? '3333';
    this.publicBaseUrl = (this.config.get<string>('APP_PUBLIC_URL') ?? `http://localhost:${port}`).replace(/\/$/, '');
  }

  async save(buffer: Buffer, key: string): Promise<{ url: string; key: string }> {
    const destination = join(this.storageRoot, key);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, buffer);
    return { url: `${this.publicBaseUrl}/uploads/${key}`, key };
  }
}
