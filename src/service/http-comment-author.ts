import { DesignError } from '../contracts/design-error.js';

export function assertHttpCommentAuthor(operation: string, input: unknown): void {
  if ((operation === 'design_create_comment' || operation === 'design_reply_comment') &&
    input && typeof input === 'object' && 'authorType' in input && input.authorType === 'agent') {
    throw new DesignError('invalid_input', 'HTTP comment requests cannot specify agent authorType.', { field: 'authorType' });
  }
}
