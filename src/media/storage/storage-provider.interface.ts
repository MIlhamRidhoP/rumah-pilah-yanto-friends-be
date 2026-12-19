export interface StorageProvider {
  save(buffer: Buffer, key: string): Promise<{ url: string; key: string }>;
  /** N9: hapus berkas (sudah tidak ada = tidak galat). Opsional supaya penyedia palsu di tes tetap sah. */
  delete?(key: string): Promise<void>;
}

export const STORAGE_PROVIDER = Symbol('STORAGE_PROVIDER');
