import { type DynamicModule, Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ActAsGuard, ViaInterceptor } from './act-as';
import { Admin, Maintenance } from './admin';
import { Backups } from './backups';
import { DRIVE_CONFIG, type DriveConfig, driveConfigFromEnv } from './config';
import { Content } from './content';
import { DriveController, PublicController } from './controller';
import { Items } from './items';
import { Jobs } from './jobs';
import { Lifecycle } from './lifecycle';
import { Links } from './links';
import { Locks } from './locks';
import { Rights } from './rights';
import { SettingsStore } from './settings';
import { Sharing } from './sharing';
import { Storage } from './storage';
import { Workers } from './workers';

@Module({})
// biome-ignore lint/complexity/noStaticOnlyClass: Nest's dynamic-module convention (`register`)
export class DriveModule {
  /** `overrides` is for tests (a throwaway bucket, no background timers). */
  static register(overrides: Partial<DriveConfig> = {}): DynamicModule {
    return {
      module: DriveModule,
      controllers: [DriveController, PublicController],
      providers: [
        { provide: DRIVE_CONFIG, useValue: { ...driveConfigFromEnv(), ...overrides } },
        Storage,
        Rights,
        SettingsStore,
        Jobs,
        Items,
        Content,
        Sharing,
        Links,
        Admin,
        Backups,
        Workers,
        Maintenance,
        Lifecycle,
        Locks,
        { provide: APP_GUARD, useClass: ActAsGuard },
        { provide: APP_INTERCEPTOR, useClass: ViaInterceptor },
      ],
      exports: [Items, Content, Jobs, Backups, Maintenance, Lifecycle, Workers, Storage, DRIVE_CONFIG],
    };
  }
}
