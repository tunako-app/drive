import { join } from 'node:path';
import { Module } from '@nestjs/common';
import { TunakoModule } from '@tunako/nest';
import { DriveCards } from './cards';
import { DriveModule } from './drive.module';

@Module({
  imports: [
    TunakoModule.forRoot({
      app: 'drive',
      migrationsDir: join(__dirname, '..', 'migrations'),
      cards: DriveCards,
    }),
    DriveModule.register(),
  ],
})
export class AppModule {}
