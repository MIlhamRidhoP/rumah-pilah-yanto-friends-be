import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';

/** Kode Prisma akibat nilai masukan: P2000 terlalu panjang, P2003 FK, P2011 null di kolom wajib, P2020 di luar rentang, P2023 data tidak konsisten. */
const KODE_PRISMA_INPUT = new Set(['P2000', 'P2003', 'P2011', 'P2020', 'P2023']);
/** Kode Postgres: 22P05 karakter tak dapat diterjemahkan, 22021 urutan byte tidak valid (mis. NUL), 22001 teks terlalu panjang, 22003 angka di luar rentang. */
const KODE_POSTGRES_INPUT = new Set(['22P05', '22021', '22001', '22003', '22P02']);

/**
 * Jaring pengaman: PrismaClientUnknownRequestError membawa kode Postgres hanya di teks pesan (`code: "22025"` dari mesin kueri,
 * atau "Code: `22025`" dari kueri mentah). Kelas 22 = data exception (nilai masukan tak sah), bukan galat server.
 * Perbaikan utama tetap di sumbernya (lihat common/teks-like.ts); ini hanya mencegah 500 bila ada jalur yang terlewat.
 */
export function kodePostgresKelas22(exception: unknown): string | null {
  const e = exception as { name?: unknown; message?: unknown } | null;
  if (!e || typeof e !== 'object' || e.name !== 'PrismaClientUnknownRequestError' || typeof e.message !== 'string') return null;
  const m = /code:\s*\\?"(22[0-9A-Z]{3})\\?"/.exec(e.message) ?? /Code:\s*`(22[0-9A-Z]{3})`/.exec(e.message);
  return m ? m[1] : null;
}

export function isGalatInputDatabase(exception: unknown): boolean {
  const e = exception as { name?: unknown; code?: unknown; meta?: { code?: unknown } } | null;
  if (!e || typeof e !== 'object') return false;
  if (e.name === 'PrismaClientValidationError') return true;
  if (kodePostgresKelas22(exception) !== null) return true;
  if (typeof e.code === 'string' && KODE_PRISMA_INPUT.has(e.code) && typeof e.name === 'string' && e.name.startsWith('PrismaClient'))
    return true;
  const pg = typeof e.meta?.code === 'string' ? e.meta.code : typeof e.code === 'string' ? e.code : '';
  return typeof e.name === 'string' && e.name.startsWith('PrismaClient') && KODE_POSTGRES_INPUT.has(pg);
}

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();

    // K2: galat parser body Express (body-parser/raw-body) membawa `status` 4xx dan `type`; jangan dijadikan 500.
    const parserStatus = !(exception instanceof HttpException) ? this.statusParserBody(exception) : null;
    // Jaring pengaman: galat Prisma/Postgres akibat input (bukan galat server) menjadi 400 dengan pesan umum.
    const inputInvalid = !(exception instanceof HttpException) && parserStatus === null && isGalatInputDatabase(exception);
    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : (parserStatus ?? (inputInvalid ? HttpStatus.BAD_REQUEST : HttpStatus.INTERNAL_SERVER_ERROR));
    const exceptionResponse = exception instanceof HttpException ? exception.getResponse() : null;
    let message =
      typeof exceptionResponse === 'string'
        ? exceptionResponse
        : ((exceptionResponse as { message?: string | string[] })?.message ?? 'Internal server error');
    if (parserStatus === HttpStatus.PAYLOAD_TOO_LARGE) message = 'Data yang dikirim terlalu besar';
    else if (parserStatus === HttpStatus.BAD_REQUEST) message = 'Isi permintaan tidak valid';
    else if (inputInvalid) message = 'Data yang dikirim tidak valid';

    if (inputInvalid) {
      // R3: jejak galat input yang dibelokkan ke 400 (tanpa body, query, atau data pribadi): hanya kode, metode, dan pola rute.
      const e = exception as { code?: unknown; meta?: { code?: unknown }; name?: unknown };
      const req = typeof ctx.getRequest === 'function' ? ctx.getRequest<Request | undefined>() : undefined;
      const kode =
        typeof e.code === 'string'
          ? e.code
          : typeof e.meta?.code === 'string'
            ? e.meta.code
            : (kodePostgresKelas22(exception) ?? String(e.name ?? 'PrismaClientValidationError'));
      const rute = (req?.route as { path?: string } | undefined)?.path ?? (req?.originalUrl ?? '').split('?')[0];
      this.logger.warn(`Galat input database dijadikan 400: kode=${kode} ${req?.method ?? '?'} ${rute}`);
    }

    if (status >= HttpStatus.INTERNAL_SERVER_ERROR) {
      this.logger.error(exception instanceof Error ? exception.stack : exception);
    }

    let data = (exceptionResponse as { data?: unknown } | null)?.data ?? null;
    if (data === null && status === HttpStatus.TOO_MANY_REQUESTS) {
      // 429 dari ThrottlerGuard: kode mesin + lama tunggu dari header Retry-After yang dipasang throttler (detik).
      const retryAfter = Number(response.getHeader?.('Retry-After'));
      data =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? { code: 'RATE_LIMITED', retryAfterSeconds: Math.ceil(retryAfter) }
          : { code: 'RATE_LIMITED' };
    }

    response.status(status).json({
      success: false,
      message: Array.isArray(message) ? message.join(', ') : message,
      // Rincian terstruktur hanya bila pengecualian menyediakannya (mis. 409 nilai katalog, K10); selain itu tetap null.
      data
    });
  }

  /** 413 (entity.too.large) dan 400 (entity.parse.failed, dst.) dari body-parser; selain itu null. */
  private statusParserBody(exception: unknown): number | null {
    const e = exception as { type?: unknown; status?: unknown; statusCode?: unknown } | null;
    if (!e || typeof e.type !== 'string' || !e.type.startsWith('entity.')) return null;
    const code = Number(e.status ?? e.statusCode);
    return code === 413 || code === 400 ? code : null;
  }
}
