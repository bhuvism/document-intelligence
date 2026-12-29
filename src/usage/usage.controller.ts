import { Controller, HttpCode, Post } from '@nestjs/common';
import type { UsageRecord } from './record';
import { UsageLog } from './usage';

/** Handed over at a time. */
const PER_COLLECTION = 200;

/** Only our own Worker asks for this: it is not on the list of what other Workers may call. */
@Controller('usage')
export class UsageController {
  constructor(private readonly usage: UsageLog) {}

  @Post('collect')
  @HttpCode(200)
  collect(): { records: UsageRecord[]; more: boolean } {
    return this.usage.collect(PER_COLLECTION);
  }
}
