import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { MailModule } from '../mail/mail.module';
import { MediaModule } from '../media/media.module';
import { authThrottlerModule } from './auth-throttle';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { MfaChallengeGuard, MfaEnrollGuard } from './guards/mfa.guards';
import { MfaController } from './mfa.controller';
import { MfaService } from './mfa.service';
import { JwtStrategy } from './strategies/jwt.strategy';

@Module({
  imports: [
    PassportModule,
    MailModule,
    MediaModule,
    authThrottlerModule(),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.get<string>('JWT_ACCESS_SECRET'),
        signOptions: { expiresIn: config.get<string>('JWT_ACCESS_TTL') }
      })
    })
  ],
  controllers: [AuthController, MfaController],
  providers: [AuthService, JwtStrategy, MfaService, MfaChallengeGuard, MfaEnrollGuard],
  exports: [AuthService, MfaService]
})
export class AuthModule {}
