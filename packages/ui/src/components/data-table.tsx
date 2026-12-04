'use client';

import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
} from '@tanstack/react-table';
import type { ReactNode } from 'react';

import { Skeleton } from './skeleton';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from './table';

export interface DataTableProps<TRow> {
  // TanStack column definitions are invariant in their value type, so a
  // mixed list of columns cannot be typed more precisely than this.
  // oxlint-disable-next-line typescript/no-explicit-any
  columns: ColumnDef<TRow, any>[];
  data: TRow[];
  /** Announced to screen readers; describes what the rows are. */
  caption: string;
  getRowId: (row: TRow) => string;
  loading?: boolean;
  /** Rendered in place of rows when there is no data. */
  empty?: ReactNode;
}

/**
 * Presents one page of server data. It never sorts or filters rows itself:
 * that would misrepresent a single page as the whole result set.
 */
export function DataTable<TRow>({
  columns,
  data,
  caption,
  getRowId,
  loading = false,
  empty,
}: DataTableProps<TRow>) {
  const table = useReactTable({
    data,
    columns,
    getRowId,
    getCoreRowModel: getCoreRowModel(),
  });
  const width = table.getAllLeafColumns().length;
  return (
    <Table aria-busy={loading || undefined}>
      <TableCaption className="sr-only">{caption}</TableCaption>
      <TableHeader>
        {table.getHeaderGroups().map((group) => (
          <TableRow key={group.id} className="hover:bg-transparent">
            {group.headers.map((header) => (
              <TableHead key={header.id} scope="col">
                {header.isPlaceholder
                  ? null
                  : flexRender(
                      header.column.columnDef.header,
                      header.getContext(),
                    )}
              </TableHead>
            ))}
          </TableRow>
        ))}
      </TableHeader>
      <TableBody>
        {loading
          ? Array.from({ length: 5 }, (_, row) => (
              <TableRow key={`loading-${row}`} className="hover:bg-transparent">
                {Array.from({ length: width }, (_, cell) => (
                  <TableCell key={cell}>
                    <Skeleton className="h-4 w-full max-w-40" />
                  </TableCell>
                ))}
              </TableRow>
            ))
          : table.getRowModel().rows.map((row) => (
              <TableRow key={row.id}>
                {row.getVisibleCells().map((cell) => (
                  <TableCell key={cell.id}>
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </TableCell>
                ))}
              </TableRow>
            ))}
        {!loading && data.length === 0 ? (
          <TableRow className="hover:bg-transparent">
            <TableCell colSpan={width} className="p-0">
              {empty}
            </TableCell>
          </TableRow>
        ) : null}
      </TableBody>
    </Table>
  );
}
