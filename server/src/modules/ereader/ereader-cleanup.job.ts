import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';

import { sanitizeLogValue } from '../../common/utils/log-sanitize.utils';
import { EreaderRepository } from './ereader.repository';

@Injectable()
export class EreaderCleanupJob {
  private readonly logger = new Logger(EreaderCleanupJob.name);

  constructor(private readonly repo: EreaderRepository) {}

  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async cleanup(): Promise<void> {
    const start = Date.now();
    this.logger.log('[ereader.cleanup] [start] - e-reader cleanup started');
    try {
      const { deletedPairings, deletedDevices } = await this.repo.purgeExpiredAndRevoked(new Date());
      this.logger.log(
        `[ereader.cleanup] [end] durationMs=${Date.now() - start} deletedPairings=${deletedPairings} deletedDevices=${deletedDevices} - e-reader cleanup completed`,
      );
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.error(
        `[ereader.cleanup] [fail] durationMs=${Date.now() - start} errorClass=${err.constructor.name} error="${sanitizeLogValue(err.message)}" - e-reader cleanup failed`,
      );
    }
  }
}
