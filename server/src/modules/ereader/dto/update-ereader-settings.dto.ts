import { IsBoolean, IsIn, IsOptional } from 'class-validator';
import { EREADER_SESSION_DAYS_OPTIONS, type EreaderSessionDays } from '@bookorbit/types';

export class UpdateEreaderSettingsDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsBoolean()
  autoRedirect?: boolean;

  @IsOptional()
  @IsIn(EREADER_SESSION_DAYS_OPTIONS)
  sessionDays?: EreaderSessionDays;
}
