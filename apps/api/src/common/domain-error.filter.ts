/**
 * `DomainError` to an HTTP status, in one place.
 *
 * The services throw typed codes rather than framework exceptions, so none of
 * them depends on Nest and each is tested with plain objects.
 *
 * The code-to-status table itself is **not** here. It is `HTTP_STATUS` in
 * `@saas/shared`, beside the codes, so a new code without a status does not
 * compile. What this file owns is the rest: which exceptions get mapped at all,
 * and what a response body looks like.
 *
 * Every response carries `code`, so a client never has to match on prose. The
 * first time somebody improves the wording, a client that matched on it breaks.
 */
import { isDatabaseUnavailable } from '@saas/db';
import { DomainError, HTTP_STATUS, codeForHttpStatus } from '@saas/shared';
import {
  ArgumentsHost,
  Catch,
  HttpException,
  HttpStatus,
  type ExceptionFilter,
} from '@nestjs/common';
import type { Response } from 'express';

/** For whoever is waiting, and it promises nothing about a write whose answer was lost. */
export const OUTAGE = 'The service cannot reach its data right now. Try again in a moment.';

@Catch()
export class DomainErrorFilter implements ExceptionFilter {
  catch(caught: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();

    let exception = caught;
    if (isDatabaseUnavailable(caught)) {
      console.error('[api] postgres is not available:', (caught as Error).message.trim());
      exception = new DomainError('UNAVAILABLE', OUTAGE);
    }

    if (exception instanceof DomainError) {
      if (exception.code === 'UNAVAILABLE') response.setHeader('Retry-After', '5');
      // `details` only when present: a refused publish carries the analyzer's
      // issue list and a refused submission its problems, each naming a field.
      response.status(HTTP_STATUS[exception.code]).json({
        code: exception.code,
        message: exception.message,
        ...(exception.details === undefined ? {} : { details: exception.details }),
      });
      return;
    }

    if (exception instanceof HttpException) {
      response.status(exception.getStatus()).json(bodyFor(exception));
      return;
    }

    // Anything unmapped. The message is logged and a fixed sentence is sent: an
    // unclassified error is by definition one nobody has read, so its text could
    // be a connection string or somebody's answers.
    console.error('[api] unhandled exception', exception);
    response
      .status(HttpStatus.INTERNAL_SERVER_ERROR)
      .json({ code: 'INTERNAL', message: 'Something went wrong on the server.' });
  }
}

/**
 * A response body for an exception Nest raised on its own.
 *
 * Two shapes arrive here and only one of them is already right:
 *
 * - `ZodPipe` throws `BadRequestException(invalidBody(...))`, whose body is an
 *   object that already carries `code` and `fields`. It is passed through
 *   unchanged, which is what keeps the field list on a 400.
 * - Everything Nest raises itself -- `UnauthorizedException` from the guard,
 *   `NotFoundException` for an unrouted path -- has a body of
 *   `{ message, error, statusCode }` and **no `code`**. Measured, not assumed:
 *   `new UnauthorizedException('...').getResponse()` is
 *   `{"message":"...","error":"Unauthorized","statusCode":401}`.
 *
 * The second shape is given a code from its status, by inverting the same table
 * the forward direction uses.
 */
function bodyFor(exception: HttpException): unknown {
  const body = exception.getResponse();
  if (typeof body === 'object' && body !== null && 'code' in body) return body;

  const status = exception.getStatus();
  return {
    code: codeForHttpStatus(status) ?? (status >= 500 ? 'INTERNAL' : 'INVALID'),
    // `exception.message`, not the body's: for a string body they are the same,
    // and for an object body Nest has already copied it there.
    message: exception.message,
  };
}
