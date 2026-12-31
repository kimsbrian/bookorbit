import { Module } from '@nestjs/common';

import { AppSettingsModule } from '../app-settings/app-settings.module';
import { AuditModule } from '../audit/audit.module';
import { BookModule } from '../book/book.module';
import { OpdsModule } from '../opds/opds.module';
import { ScannerModule } from '../scanner/scanner.module';
import { EreaderApiController } from './ereader-api.controller';
import { EreaderAuthService } from './ereader-auth.service';
import { EreaderCleanupJob } from './ereader-cleanup.job';
import { EreaderPortalController } from './ereader-portal.controller';
import { EreaderRepository } from './ereader.repository';
import { EreaderSettingsService } from './ereader-settings.service';
import { EreaderShortcutController } from './ereader-shortcut.controller';

@Module({
  imports: [AppSettingsModule, AuditModule, BookModule, OpdsModule, ScannerModule],
  controllers: [EreaderPortalController, EreaderShortcutController, EreaderApiController],
  providers: [EreaderRepository, EreaderSettingsService, EreaderAuthService, EreaderCleanupJob],
  exports: [EreaderSettingsService, EreaderAuthService],
})
export class EreaderModule {}
