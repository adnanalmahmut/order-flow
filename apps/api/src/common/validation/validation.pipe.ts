import { StandardSchemaValidationPipe } from '@nestjs/common';

import { mapValidationIssues } from './validation-error.mapper.js';
import { ValidationException } from './validation.exception.js';

export function createValidationPipe() {
  return new StandardSchemaValidationPipe({
    transform: true,

    exceptionFactory: (issues) => {
      const errors = mapValidationIssues(issues);
      return new ValidationException(errors);
    },
  });
}
