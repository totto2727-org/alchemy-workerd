import { Data, Predicate } from 'effect'

export class IntegrationError extends Data.TaggedError('IntegrationError')<{ message: string; cause: unknown }> {}

export const hasErrorCode = (cause: unknown, code: string): boolean =>
  Predicate.hasProperty(cause, 'code') && cause.code === code
