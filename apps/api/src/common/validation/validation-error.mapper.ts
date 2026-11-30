import type {
  ValidationFieldError,
  ValidationFieldErrorCode,
} from './validation-error.js';
import { VALIDATION_ERROR_CODES } from './validation-error.js';

interface ZodValidationIssue {
  readonly message: string;
  readonly path?: readonly (PropertyKey | { readonly key: PropertyKey })[];
  readonly code?: string;
  readonly format?: string;
  readonly keys?: readonly string[];
}

export function mapValidationIssues(
  issues: readonly ZodValidationIssue[],
): ValidationFieldError[] {
  return issues.flatMap(mapValidationIssue);
}

function mapValidationIssue(issue: ZodValidationIssue): ValidationFieldError[] {
  // z.strictObject() extra properties
  if (issue.code === 'unrecognized_keys' && issue.keys?.length) {
    const parentPath = getIssuePath(issue.path);

    return issue.keys.map((key) => ({
      path: parentPath === '$' ? key : `${parentPath}.${key}`,
      code: VALIDATION_ERROR_CODES.UNKNOWN_FIELD,
      message: `Unknown field: ${key}`,
    }));
  }

  return [
    {
      path: getIssuePath(issue.path),
      code: getIssueCode(issue),
      message: issue.message,
    },
  ];
}

function getIssueCode(issue: ZodValidationIssue): ValidationFieldErrorCode {
  switch (issue.code) {
    case 'invalid_type':
      return VALIDATION_ERROR_CODES.INVALID_TYPE;

    case 'invalid_format':
      return getFormatCode(issue.format);

    case 'too_small':
      return VALIDATION_ERROR_CODES.TOO_SMALL;

    case 'too_big':
      return VALIDATION_ERROR_CODES.TOO_BIG;

    case 'invalid_value':
      return VALIDATION_ERROR_CODES.INVALID_VALUE;

    case 'unrecognized_keys':
      return VALIDATION_ERROR_CODES.UNKNOWN_FIELD;

    default:
      return VALIDATION_ERROR_CODES.VALIDATION_ERROR;
  }
}

function getFormatCode(format?: string): ValidationFieldErrorCode {
  switch (format) {
    case 'email':
      return VALIDATION_ERROR_CODES.INVALID_EMAIL;

    case 'uuid':
      return VALIDATION_ERROR_CODES.INVALID_UUID;

    case 'url':
      return VALIDATION_ERROR_CODES.INVALID_URL;

    default:
      return VALIDATION_ERROR_CODES.INVALID_VALUE;
  }
}

function getIssuePath(path?: ZodValidationIssue['path']): string {
  if (!path?.length) {
    return '$';
  }

  return path
    .map((segment) => {
      if (typeof segment === 'object' && segment !== null && 'key' in segment) {
        return String(segment.key);
      }

      return String(segment);
    })
    .join('.');
}
