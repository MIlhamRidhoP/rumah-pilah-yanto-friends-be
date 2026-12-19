import { join } from 'node:path';
import 'reflect-metadata';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { parseTrustProxy } from './auth/auth-throttle';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { ResponseInterceptor } from './common/interceptors/response.interceptor';
import { pipaGlobal } from './common/pipa-global';
import { noStoreApiMiddleware } from './common/http/no-store';
import { securityHeadersMiddleware } from './common/http/security-headers';
import { applyStaticHeaders } from './media/static-headers';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const config = app.get(ConfigService);

  const isProduction = config.get<string>('NODE_ENV') === 'production';
  const allowedOrigins = (config.get<string>('CORS_ORIGIN') ?? 'https://rumahpilah.org').split(',').map((origin) => origin.trim());
  app.enableCors({ origin: isProduction ? allowedOrigins : true, credentials: true });
  // A25: tanpa X-Powered-By, plus header keamanan dasar (lihat security-headers.ts). Cek ulang di belakang reverse proxy saat deploy.
  app.disable('x-powered-by');
  // Di belakang reverse proxy setel TRUST_PROXY (jumlah hop, mis. 1) agar batas laju menghitung IP pengunjung; bawaan false.
  app.set('trust proxy', parseTrustProxy(config.get<string>('TRUST_PROXY')));
  app.use(securityHeadersMiddleware(isProduction));
  app.use(noStoreApiMiddleware());
  app.useStaticAssets(config.get<string>('STORAGE_ROOT') ?? join(process.cwd(), 'storage'), {
    prefix: '/uploads',
    setHeaders: (res, filePath) => applyStaticHeaders(res, filePath)
  });
  app.setGlobalPrefix('api');
  // A12: pesan galat validasi bawaan (Inggris) diterjemahkan; pesan kustom DTO dibiarkan.
  // QueryStringPipe lebih dulu: query bernama bertipe string yang berupa array/objek ditolak 400 (bukan 500 di service).
  // InputAnehPipe menolak NUL, surrogate tak berpasangan, dan kunci constructor/__proto__/prototype sebelum ValidationPipe (lihat pipa-global.ts).
  app.useGlobalPipes(...pipaGlobal());
  app.useGlobalInterceptors(new ResponseInterceptor());
  app.useGlobalFilters(new HttpExceptionFilter());

  if (!isProduction) {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('RumahPilah API')
      .setDescription('Bank sampah / waste-bank platform API for Bandung communities')
      .setVersion('0.1.0')
      .addBearerAuth()
      .build();
    const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup('api/docs', app, document);
  }

  const port = config.get<number>('API_PORT') ?? 3333;
  await app.listen(port);
  // eslint-disable-next-line no-console
  console.log(`Green Community API listening on http://localhost:${port}/api`);
}

bootstrap().catch((e) => {
  console.error('API gagal dinyalakan:', e);
  process.exit(1);
});
