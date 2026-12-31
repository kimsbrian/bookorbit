import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import {
  DEFAULT_EREADER_SESSION_DAYS,
  EREADER_SESSION_DAYS_OPTIONS,
  type EreaderSessionDays,
  type EreaderSettings,
  type UpdateEreaderSettingsRequest,
} from '@bookorbit/types';

import { StatsCache } from '../../common/cache/stats-cache';
import { APP_SETTING_KEYS, EREADER_MANAGED_SETTING_KEYS } from '../../common/constants/app-settings.constants';
import { appConfig } from '../../config/config';
import { AppSettingsRepository } from '../app-settings/app-settings.repository';

const SETTINGS_CACHE_TTL_MS = 15_000;

function parseSessionDays(raw: string | undefined): EreaderSessionDays {
  if (!raw) return DEFAULT_EREADER_SESSION_DAYS;
  const parsed = Number.parseInt(raw, 10);
  return (EREADER_SESSION_DAYS_OPTIONS as readonly number[]).includes(parsed) ? (parsed as EreaderSessionDays) : DEFAULT_EREADER_SESSION_DAYS;
}

@Injectable()
export class EreaderSettingsService {
  private readonly cache = new StatsCache({ ttlMs: SETTINGS_CACHE_TTL_MS, maxEntries: 4 });

  constructor(
    private readonly appSettingsRepo: AppSettingsRepository,
    @Inject(appConfig.KEY) private readonly app: ConfigType<typeof appConfig>,
  ) {}

  async getSettings(): Promise<EreaderSettings> {
    const stored = await this.cache.get('ereader-settings', 'config', async () => {
      const rows = await this.appSettingsRepo.findMany([...EREADER_MANAGED_SETTING_KEYS]);
      const map = new Map(rows.map((row) => [row.key, row.value]));
      return {
        enabled: map.get(APP_SETTING_KEYS.EREADER_ENABLED) === 'true',
        autoRedirect: map.get(APP_SETTING_KEYS.EREADER_AUTO_REDIRECT) !== 'false',
        sessionDays: parseSessionDays(map.get(APP_SETTING_KEYS.EREADER_SESSION_DAYS)),
      };
    });

    const baseUrl = this.app.appUrl.replace(/\/+$/, '');
    return {
      enabled: stored.enabled,
      autoRedirect: stored.autoRedirect,
      sessionDays: stored.sessionDays,
      kindleUrl: `${baseUrl}/kindle`,
      koboUrl: `${baseUrl}/kobo`,
      pairUrl: `${baseUrl}/pair`,
    };
  }

  async isEnabled(): Promise<boolean> {
    return (await this.getSettings()).enabled;
  }

  async updateSettings(patch: UpdateEreaderSettingsRequest): Promise<EreaderSettings> {
    const updates: Array<{ key: string; value: string }> = [];
    if (patch.enabled !== undefined) {
      updates.push({ key: APP_SETTING_KEYS.EREADER_ENABLED, value: String(patch.enabled) });
    }
    if (patch.autoRedirect !== undefined) {
      updates.push({ key: APP_SETTING_KEYS.EREADER_AUTO_REDIRECT, value: String(patch.autoRedirect) });
    }
    if (patch.sessionDays !== undefined) {
      updates.push({ key: APP_SETTING_KEYS.EREADER_SESSION_DAYS, value: String(patch.sessionDays) });
    }

    if (updates.length > 0) {
      await this.appSettingsRepo.upsertMany(updates);
      this.cache.clearForScope('ereader-settings');
    }

    return this.getSettings();
  }
}
