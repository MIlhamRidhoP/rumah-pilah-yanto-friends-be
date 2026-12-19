import { Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MediaController } from './media.controller';
import { mediaThrottlerModule } from './media-throttle';
import { MediaService } from './media.service';
import { FtpStorageProvider } from './storage/ftp-storage.provider';
import { LocalStorageProvider } from './storage/local-storage.provider';
import { STORAGE_PROVIDER } from './storage/storage-provider.interface';

const logger = new Logger('MediaModule');

@Module({
  imports: [mediaThrottlerModule()],
  controllers: [MediaController],
  providers: [
    MediaService,
    {
      provide: STORAGE_PROVIDER,
      useFactory: (config: ConfigService) => {
        const driver = config.get<string>('STORAGE_DRIVER') === 'ftp' ? 'ftp' : 'local';
        logger.log(`Storage driver: ${driver}`);
        return driver === 'ftp' ? new FtpStorageProvider(config) : new LocalStorageProvider(config);
      },
      inject: [ConfigService]
    }
  ],
  exports: [MediaService]
})
export class MediaModule {}
