import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';

import { formatDateTime, formatMoney } from '../lib/format';
import { Button } from './button';
import { ConfirmDialog } from './confirm-dialog';
import { CursorPager } from './cursor-pager';
import { DataTable } from './data-table';
import { ModalBlock, ModalBlockBody, ModalBlockHeader } from './modal-block';
import { SearchInput } from './search-input';

function Modal() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>Open</Button>
      <ModalBlock open={open} onOpenChange={setOpen}>
        <ModalBlockHeader
          title="Sign in"
          description="Use your email and password."
        />
        <ModalBlockBody>
          <input aria-label="Email" />
        </ModalBlockBody>
      </ModalBlock>
    </>
  );
}

describe('ModalBlock', () => {
  it('uses the visible title and description as its accessible name, and returns focus on Escape', async () => {
    const user = userEvent.setup();
    render(<Modal />);
    const trigger = screen.getByRole('button', { name: 'Open' });
    await user.click(trigger);
    const dialog = screen.getByRole('dialog', { name: 'Sign in' });
    expect(dialog.getAttribute('aria-describedby')).toBeTruthy();
    expect(
      document.getElementById(dialog.getAttribute('aria-describedby')!)
        ?.textContent,
    ).toBe('Use your email and password.');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});

describe('ConfirmDialog', () => {
  it('cannot be dismissed while the action is pending', async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    render(
      <ConfirmDialog
        open
        onOpenChange={onOpenChange}
        title="Archive?"
        description="Hidden from the storefront."
        confirmLabel="Archive"
        pending
        onConfirm={() => undefined}
      />,
    );
    await user.keyboard('{Escape}');
    expect(onOpenChange).not.toHaveBeenCalled();
    const confirm = screen.getByRole('button', { name: 'Archive' });
    expect(confirm).toHaveProperty('disabled', true);
    expect(confirm.getAttribute('aria-busy')).toBe('true');
  });
});

describe('Button', () => {
  it('blocks repeat activation while pending', async () => {
    const onClick = vi.fn();
    render(
      <Button pending onClick={onClick}>
        Save
      </Button>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onClick).not.toHaveBeenCalled();
  });
});

describe('CursorPager', () => {
  it('renders nothing when there is a single page', () => {
    const { container } = render(
      <CursorPager
        hasPrevious={false}
        hasNext={false}
        onPrevious={() => undefined}
        onNext={() => undefined}
      />,
    );
    expect(container.innerHTML).toBe('');
  });

  it('disables the unavailable direction', () => {
    render(
      <CursorPager
        hasPrevious={false}
        hasNext
        onPrevious={() => undefined}
        onNext={() => undefined}
      />,
    );
    expect(screen.getByRole('button', { name: 'Previous' })).toHaveProperty(
      'disabled',
      true,
    );
    expect(screen.getByRole('button', { name: 'Next' })).toHaveProperty(
      'disabled',
      false,
    );
  });
});

describe('DataTable', () => {
  const columns = [{ accessorKey: 'name', header: 'Name' }];

  it('shows the empty state only when loaded with no rows', () => {
    const { rerender } = render(
      <DataTable
        columns={columns}
        data={[]}
        caption="Stores"
        getRowId={(r: { name: string }) => r.name}
        loading
        empty={<p>No stores</p>}
      />,
    );
    expect(screen.queryByText('No stores')).toBeNull();
    expect(screen.getByRole('table').getAttribute('aria-busy')).toBe('true');
    rerender(
      <DataTable
        columns={columns}
        data={[]}
        caption="Stores"
        getRowId={(r: { name: string }) => r.name}
        empty={<p>No stores</p>}
      />,
    );
    expect(screen.getByText('No stores')).toBeTruthy();
  });

  it('renders rows with a caption for assistive technology', () => {
    render(
      <DataTable
        columns={columns}
        data={[{ name: 'Northwind' }]}
        caption="Stores"
        getRowId={(r) => r.name}
      />,
    );
    expect(screen.getByRole('table', { name: 'Stores' })).toBeTruthy();
    expect(screen.getByRole('cell', { name: 'Northwind' })).toBeTruthy();
  });
});

describe('SearchInput', () => {
  it('reports the value after typing pauses, and immediately on clear', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const onValueChange = vi.fn();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(
      <SearchInput
        label="Search products"
        value=""
        onValueChange={onValueChange}
      />,
    );
    await user.type(
      screen.getByRole('searchbox', { name: 'Search products' }),
      'mug',
    );
    expect(onValueChange).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(onValueChange).toHaveBeenLastCalledWith('mug');
    await user.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(onValueChange).toHaveBeenLastCalledWith('');
    vi.useRealTimers();
  });
});

describe('formatters', () => {
  it('formats minor units as US dollars', () => {
    expect(formatMoney(129999)).toBe('$1,299.99');
    expect(formatMoney(5)).toBe('$0.05');
  });

  it('formats timestamps deterministically in UTC', () => {
    expect(formatDateTime('2026-12-01T14:30:00Z')).toBe(
      'Dec 1, 2026, 2:30 PM UTC',
    );
    expect(formatDateTime('2026-12-01T23:30:00Z', 'date')).toBe('Dec 1, 2026');
    expect(formatDateTime('not a date')).toBe('—');
  });
});

describe('ConfirmDialog focus', () => {
  it('returns focus to the control that opened it', async () => {
    const user = userEvent.setup();
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <Button onClick={() => setOpen(true)}>Archive product</Button>
          <ConfirmDialog
            open={open}
            onOpenChange={setOpen}
            title="Archive?"
            description="Hidden from the storefront."
            confirmLabel="Archive"
            onConfirm={() => setOpen(false)}
          />
        </>
      );
    }
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Archive product' });
    await user.click(trigger);
    await user.click(screen.getByRole('button', { name: 'Archive' }));
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});
