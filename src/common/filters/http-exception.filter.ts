import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { Response } from 'express';

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();

    const status = exception instanceof HttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;
    const exceptionResponse = exception instanceof HttpException ? exception.getResponse() : null;
    const message =
      typeof exceptionResponse === 'string'
        ? exceptionResponse
        : ((exceptionResponse as { message?: string | string[] })?.message ?? 'Internal server error');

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
}
