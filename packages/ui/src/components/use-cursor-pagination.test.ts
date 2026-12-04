import { act, renderHook } from '@testing-library/react';

import { useCursorPagination } from './use-cursor-pagination';

describe('useCursorPagination', () => {
  it('walks forward and back over API cursors', () => {
    const { result } = renderHook(() => useCursorPagination());
    expect(result.current).toMatchObject({
      cursor: undefined,
      page: 1,
      hasPrevious: false,
    });
    act(() => result.current.next('c2'));
    act(() => result.current.next('c3'));
    expect(result.current).toMatchObject({
      cursor: 'c3',
      page: 3,
      hasPrevious: true,
    });
    act(() => result.current.previous());
    expect(result.current).toMatchObject({ cursor: 'c2', page: 2 });
    act(() => result.current.next(null));
    expect(result.current.page).toBe(2);
    act(() => result.current.reset());
    expect(result.current).toMatchObject({ cursor: undefined, page: 1 });
  });
});
