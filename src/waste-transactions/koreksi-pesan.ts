/**
 * Pesan galat koreksi/hapus setoran yang dipakai BERSAMA oleh correctByStaff/remove dan oleh pratinjau dampak
 * (`wouldBeRejected.message` dan `blockers[].message` harus sama persis dengan galat nyata).
 */
export const MSG_KOREKSI_POIN_MINUS = 'Koreksi ditolak: saldo poin anggota akan menjadi minus. Poin tidak boleh minus.';
export const MSG_KOREKSI_SALDO_MINUS = 'Koreksi ditolak: saldo tabungan anggota akan menjadi minus. Saldo tidak boleh minus.';
export const MSG_HAPUS_POIN_MINUS = 'Hapus ditolak: saldo poin anggota akan menjadi minus. Poin tidak boleh minus.';
export const MSG_HAPUS_SALDO_MINUS = 'Hapus ditolak: saldo tabungan anggota akan menjadi minus. Saldo tidak boleh minus.';
export const MSG_SUDAH_DIBAYAR_KOREKSI = 'Uang setoran ini sudah dibayarkan. Batalkan penanda "sudah dibayar" dulu sebelum mengoreksi.';
export const MSG_SUDAH_DIBAYAR_HAPUS = 'Uang setoran ini sudah dibayarkan. Batalkan penanda "sudah dibayar" dulu sebelum menghapus.';
export const MSG_SUDAH_DISELESAIKAN = 'Setoran ini sudah masuk penyelesaian bank sampah. Batalkan penyelesaiannya dulu.';
