import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { KomunitasModule } from '../komunitas/komunitas.module';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

@Module({
  imports: [AuthModule, KomunitasModule],
  controllers: [UsersController],
  providers: [UsersService],
  exports: [UsersService]
})
export class UsersModule {}
