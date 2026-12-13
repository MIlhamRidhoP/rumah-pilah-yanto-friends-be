import { join } from 'node:path';
import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { ResponseInterceptor } from './common/interceptors/response.interceptor';
import { securityHeadersMiddleware } from './common/http/security-headers';
import { applyStaticHeaders } from './media/static-headers';
import { validationExceptionFactory } from './common/validation-messages';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const config = app.get(ConfigService);

  const isProduction = config.get<string>('NODE_ENV') === 'production';
  const allowedOrigins = (config.get<string>('CORS_ORIGIN') ?? 'https://rumahpilah.org').split(',').map((origin) => origin.trim());
  app.enableCors({ origin: isProduction ? allowedOrigins : true, credentials: true });
  // A25: tanpa X-Powered-By, plus header keamanan dasar (lihat security-headers.ts). Cek ulang di belakang reverse proxy saat deploy.
  app.disable('x-powered-by');
  app.use(securityHeadersMiddleware(isProduction));
  app.useStaticAssets(config.get<string>('STORAGE_ROOT') ?? join(process.cwd(), 'storage'), {
    prefix: '/uploads',
    setHeaders: (res, filePath) => applyStaticHeaders(res, filePath)
  });
  app.setGlobalPrefix('api');
  // A12: pesan galat validasi bawaan (Inggris) diterjemahkan; pesan kustom DTO dibiarkan.
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false, exceptionFactory: validationExceptionFactory })
  );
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

bootstrap();
