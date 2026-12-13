export interface StorageProvider {
  save(buffer: Buffer, key: string): Promise<{ url: string; key: string }>;
}

export const STORAGE_PROVIDER = Symbol('STORAGE_PROVIDER');
