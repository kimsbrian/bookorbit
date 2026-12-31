import { Controller, Get, Post, Req, Res } from '@nestjs/common';
import { RouteConfig } from '@nestjs/platform-fastify';
import { Throttle } from '@nestjs/throttler';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { InteractiveOnly } from '../../../common/decorators/api-key-policy.decorator';
import { Public } from '../../../common/decorators/public.decorator';
import { OidcRelayService } from './oidc-relay.service';

const ONE_MINUTE_MS = 60_000;
const RELAY_CONFIRM_BODY_LIMIT_BYTES = 16 * 1024;

@Controller('auth/oidc/relay')
@InteractiveOnly()
@Public()
export class OidcRelayController {
  constructor(private readonly relayService: OidcRelayService) {}

  @Throttle({ default: { limit: 20, ttl: ONE_MINUTE_MS } })
  @Get('authorize')
  authorize(@Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    return this.relayService.handleAuthorize(req, reply);
  }

  @Throttle({ default: { limit: 20, ttl: ONE_MINUTE_MS } })
  @Get('callback')
  callback(@Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    return this.relayService.handleUpstreamCallback(req, reply);
  }

  @Throttle({ default: { limit: 20, ttl: ONE_MINUTE_MS } })
  @RouteConfig({ bodyLimit: RELAY_CONFIRM_BODY_LIMIT_BYTES })
  @Post('confirm')
  confirm(@Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    return this.relayService.handleConfirmation(req, reply);
  }
}
