import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Patch, Post, Query, Req } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { AuditAction, AuditResource, Permission } from '@bookorbit/types';
import type { FastifyRequest } from 'fastify';

import { InteractiveOnly } from '../../common/decorators/api-key-policy.decorator';
import { Auditable } from '../../common/decorators/auditable.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ForbidPermission } from '../../common/decorators/forbid-permission.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import type { RequestUser } from '../../common/types/request-user';
import { ApproveEreaderPairingDto, DenyEreaderPairingDto, LookupEreaderPairingDto } from './dto/ereader-pairing.dto';
import { UpdateEreaderSettingsDto } from './dto/update-ereader-settings.dto';
import { EreaderAuthService } from './ereader-auth.service';
import { EreaderSettingsService } from './ereader-settings.service';

const ONE_MINUTE_MS = 60_000;

@Controller('ereader-portal')
@InteractiveOnly()
export class EreaderApiController {
  constructor(
    private readonly settingsService: EreaderSettingsService,
    private readonly authService: EreaderAuthService,
  ) {}

  @Get('settings')
  getSettings() {
    return this.settingsService.getSettings();
  }

  @Patch('settings')
  @HttpCode(HttpStatus.OK)
  @RequirePermission(Permission.ManageAppSettings)
  @Auditable({
    action: AuditAction.AppSettingsUpdate,
    resource: AuditResource.AppSettings,
    description: 'Updated e-reader portal settings',
  })
  updateSettings(@Body() dto: UpdateEreaderSettingsDto) {
    return this.settingsService.updateSettings(dto);
  }

  @Post('pair/lookup')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 15, ttl: ONE_MINUTE_MS } })
  @ForbidPermission(Permission.DemoRestricted, 'Demo-restricted accounts cannot pair e-reader devices')
  lookupPairing(@Body() dto: LookupEreaderPairingDto, @CurrentUser() user: RequestUser) {
    return this.authService.lookupPairingCode(dto.code, user);
  }

  @Post('pair/approve')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: ONE_MINUTE_MS } })
  @ForbidPermission(Permission.DemoRestricted, 'Demo-restricted accounts cannot pair e-reader devices')
  approvePairing(@Body() dto: ApproveEreaderPairingDto, @CurrentUser() user: RequestUser, @Req() req: FastifyRequest) {
    return this.authService.approvePairingCode(dto.code, dto.deviceName, user, req.ip);
  }

  @Post('pair/deny')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: ONE_MINUTE_MS } })
  @ForbidPermission(Permission.DemoRestricted, 'Demo-restricted accounts cannot pair e-reader devices')
  denyPairing(@Body() dto: DenyEreaderPairingDto, @CurrentUser() user: RequestUser) {
    return this.authService.denyPairingCode(dto.code, user);
  }

  @Get('devices')
  listDevices(@CurrentUser() user: RequestUser, @Query('scope') scope?: string) {
    return this.authService.listDevices(user, scope === 'all' ? 'all' : 'mine');
  }

  @Delete('devices/:id')
  @HttpCode(HttpStatus.OK)
  revokeDevice(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: RequestUser, @Req() req: FastifyRequest) {
    return this.authService.revokeDevice(id, user, req.ip);
  }
}
