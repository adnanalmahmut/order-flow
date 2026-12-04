import { fieldErrorsOf } from './messages';
import { minorToDollarsInput, parseDollarsToMinor } from './money';
import { ApiProblem } from './problem';

describe('parseDollarsToMinor', () => {
  it.each([
    ['12', 1200],
    ['12.5', 1250],
    ['12.05', 1205],
    ['$1,299.99', 129999],
    [' 0.01 ', 1],
  ])('%s -> %d cents', (input, cents) =>
    expect(parseDollarsToMinor(input)).toBe(cents),
  );

  it.each(['', '0', '0.00', '-5', '12.345', 'abc', '1e3', '12.'])(
    'rejects %s',
    (input) => expect(parseDollarsToMinor(input)).toBeNull(),
  );

  it('round-trips through the editable form', () => {
    expect(minorToDollarsInput(129999)).toBe('1299.99');
    expect(minorToDollarsInput(1205)).toBe('12.05');
    expect(parseDollarsToMinor(minorToDollarsInput(1))).toBe(1);
  });
});

describe('fieldErrorsOf', () => {
  it('returns field errors from validation problems only', () => {
    const validation = new ApiProblem(
      400,
      'VALIDATION_ERROR',
      'x',
      'api',
      'r',
      [{ path: 'sku', code: 'invalid_string', message: 'Invalid' }],
    );
    expect(fieldErrorsOf(validation)).toEqual([
      { path: 'sku', message: 'Invalid' },
    ]);
    expect(
      fieldErrorsOf(new ApiProblem(409, 'CATALOG_CONFLICT', 'x', 'api')),
    ).toEqual([]);
  });
});
