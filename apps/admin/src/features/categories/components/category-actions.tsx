'use client';

import { describeError } from '@repo/api-client/messages';
import type { CategoryDto } from '@repo/api-client/model';
import { Button } from '@repo/ui/components/button';
import { ConfirmDialog } from '@repo/ui/components/confirm-dialog';
import { toast } from '@repo/ui/components/toaster';
import { useState } from 'react';

import { useArchiveCategory } from '../api/category-queries';
import { CategoryDialog } from './category-dialog';

export function CategoryActions({ category }: { category: CategoryDto }) {
  const archive = useArchiveCategory(category.id);
  const [renaming, setRenaming] = useState(false);
  const [archiving, setArchiving] = useState(false);
  if (category.status === 'archived') return null;
  return (
    <div className="flex justify-end gap-2">
      <Button
        size="sm"
        variant="outline"
        onClick={() => setRenaming(true)}
        aria-label={`Rename ${category.name}`}
      >
        Rename
      </Button>
      <Button
        size="sm"
        variant="ghost"
        onClick={() => setArchiving(true)}
        aria-label={`Archive ${category.name}`}
      >
        Archive
      </Button>
      <CategoryDialog
        category={category}
        open={renaming}
        onOpenChange={setRenaming}
      />
      <ConfirmDialog
        open={archiving}
        onOpenChange={setArchiving}
        title={`Archive ${category.name}?`}
        description="Merchants can no longer assign it. Archiving cannot be undone."
        confirmLabel="Archive category"
        tone="destructive"
        pending={archive.isPending}
        onConfirm={() =>
          archive.mutate(undefined, {
            onSuccess: () => {
              setArchiving(false);
              toast.success('Category archived');
            },
            onError: (error) => {
              setArchiving(false);
              toast.error(describeError(error));
            },
          })
        }
      />
    </div>
  );
}
