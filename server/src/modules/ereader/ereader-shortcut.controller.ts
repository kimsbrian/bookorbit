import { Controller, Get, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';

import { InteractiveOnly } from '../../common/decorators/api-key-policy.decorator';
import { Public } from '../../common/decorators/public.decorator';

@Controller('kindle')
@InteractiveOnly()
@Public()
export class EreaderShortcutController {
  @Get()
  redirectToPortal(@Res() reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store, max-age=0');
    reply.header('Referrer-Policy', 'no-referrer');
    return reply.status(302).redirect('/ereader');
  }
}
