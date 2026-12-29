import { Body, Controller, Headers, HttpCode, HttpException, Logger, Post } from '@nestjs/common';
import type { z } from 'zod';
import { forTask, UsageLog } from '../usage/usage';
import { appFrom, orCode } from '../analyze/errors';
import { BillMatcher, billQuestion, type DiscountScope, type LineMatch } from '../cloudflare/bill-matcher';
import { FieldPicker, fieldQuestion, type ClaimAmount } from '../cloudflare/field-picker';

/**
 * Questions about a hospital claim that need judgement. Callers send no names,
 * and do the arithmetic themselves. Nothing is stored here.
 */
@Controller('claims')
export class ClaimsController {
  private readonly log = new Logger(ClaimsController.name);

  constructor(private readonly bills: BillMatcher, private readonly fields: FieldPicker, private readonly usage: UsageLog) {}

  /** Which agreed rate each bill line is about. */
  @Post('match')
  @HttpCode(200)
  match(@Body() body: unknown, @Headers('x-app') app?: string): Promise<{ matches: LineMatch[]; discounts: DiscountScope[] }> {
    const question = valid(billQuestion, body);
    return orCode(this.log, async () => {
      const { result: { neurons, ...answer } } = await this.usage.track({ app: appFrom(app), route: 'match' }, () => forTask('match bill lines', [], () => this.bills.match(question)));
      this.log.log(`matched ${question.lines.length} bill line(s) to ${question.items.length} item(s), ~${Math.round(neurons)} neurons`);
      return answer;
    });
  }

  /** Which printed amount is which billing field. */
  @Post('fields')
  @HttpCode(200)
  pick(@Body() body: unknown, @Headers('x-app') app?: string): Promise<{ picks: Partial<Record<ClaimAmount, number>> }> {
    const question = valid(fieldQuestion, body);
    return orCode(this.log, async () => {
      const { result: { picks, neurons } } = await this.usage.track({ app: appFrom(app), route: 'fields' }, () => forTask('find amounts', [], () => this.fields.pick(question)));
      this.log.log(`picked ${Object.keys(picks).length} of ${question.wanted.length} amount(s), ~${Math.round(neurons)} neurons`);
      return { picks };
    });
  }
}

function valid<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new HttpException({ error: 'bad_request' }, 400);
  return parsed.data;
}
