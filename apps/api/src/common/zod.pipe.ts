/**
 * A validation pipe that takes a schema, per argument.
 *
 * **Per argument, not global**, and that is the design rather than a shortcut.
 * Nest's usual pattern is a class-validator DTO class per endpoint, and this
 * codebase already has its shapes: they live in `packages/shared` as zod schemas
 * that the web app, the E2E suite and this API all import. A DTO class would be a
 * second definition of every request body, and two definitions of one shape agree
 * right up until one of them changes.
 *
 * A global zod pipe cannot work either, because it has no way to know which
 * schema belongs to which parameter. So the schema is named at the call site:
 *
 *     @Post()
 *     create(@Body(new ZodPipe(createDocumentSchema)) input: CreateDocumentInput) {}
 *
 * ---------------------------------------------------------------------------
 * The issue list never reaches the client
 *
 * Zod's message names internal field paths and, for a value that failed a length
 * rule, quotes the input back. In this product that input is a destination URL
 * (which can carry a signed token) or somebody's password. The response is a
 * fixed sentence plus the field NAMES, which is enough for a form to highlight what to fix and carries
 * none of the values.
 */
import {
  BadRequestException,
  Injectable,
  type ArgumentMetadata,
  type PipeTransform,
} from '@nestjs/common';
import { isStorableText } from '@saas/shared';
import type { ZodType } from 'zod';

/** The response body a failed parse produces. Exported so the filter and the tests share it. */
export interface InvalidBody {
  readonly code: 'INVALID';
  readonly message: string;
  readonly fields: string[];
}

export function invalidBody(fields: readonly string[]): InvalidBody {
  return {
    code: 'INVALID',
    message: 'That request was not in a shape this server accepts.',
    fields: [...fields],
  };
}

/** The field names a zod error names, de-duplicated, in first-seen order. */
export function fieldsOf(issues: readonly { path: readonly PropertyKey[] }[]): string[] {
  return [
    ...new Set(issues.map((issue) => issue.path.join('.')).filter((path) => path.length > 0)),
  ];
}

/** Where a payload holds text Postgres cannot store. Unchecked, each one is a 500. */
function unstorable(value: unknown, path: PropertyKey[] = []): { path: PropertyKey[] }[] {
  if (typeof value === 'string') return isStorableText(value) ? [] : [{ path }];
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) => unstorable(child, [...path, key]));
}

/**
 * `ZodType<Out>` leaves the schema's INPUT type as `unknown`. A schema with a
 * `.transform` or a default takes in a different type from the one it gives back,
 * and the pipe only cares about the second.
 */
@Injectable()
export class ZodPipe<Out> implements PipeTransform<unknown, Out> {
  constructor(private readonly schema: ZodType<Out>) {}

  transform(value: unknown, metadata?: ArgumentMetadata): Out {
    // Express 5 leaves the body undefined when a request has none. Read as an empty
    // object, the answer still names the fields that are missing.
    const input = metadata?.type === 'body' ? (value ?? {}) : value;
    const parsed = this.schema.safeParse(input);
    const issues = parsed.success ? unstorable(parsed.data) : parsed.error.issues;
    if (parsed.success && issues.length === 0) return parsed.data;
    throw new BadRequestException(invalidBody(fieldsOf(issues)));
  }
}
