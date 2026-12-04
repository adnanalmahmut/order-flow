'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { describeError, fieldErrorsOf } from '@repo/api-client/messages';
import type { CategoryDto } from '@repo/api-client/model';
import {
  categoryAdminControllerCreateV1BodyNameMax as NAME_MAX,
  categoryAdminControllerCreateV1BodyNameMin as NAME_MIN,
} from '@repo/api-client/schemas/category-admin';
import { Button } from '@repo/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@repo/ui/components/dialog';
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@repo/ui/components/form';
import { Input } from '@repo/ui/components/input';
import { toast } from '@repo/ui/components/toaster';
import { useForm } from 'react-hook-form';
import { z } from 'zod';

import { useCreateCategory, useRenameCategory } from '../api/category-queries';

const schema = z.object({
  name: z
    .string()
    .trim()
    .min(NAME_MIN, `Use at least ${NAME_MIN} characters.`)
    .max(NAME_MAX, `Use at most ${NAME_MAX} characters.`),
});
type Values = z.infer<typeof schema>;

/** Creates a category, or renames `category` when given. */
export function CategoryDialog({
  category,
  open,
  onOpenChange,
}: {
  category?: CategoryDto;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const create = useCreateCategory();
  const rename = useRenameCategory(category?.id ?? '');
  const mutation = category ? rename : create;
  const form = useForm<Values>({
    resolver: zodResolver(schema),
    values: { name: category?.name ?? '' },
  });

  const submit = (values: Values) =>
    mutation.mutate(values.name, {
      onSuccess: () => {
        toast.success(category ? 'Category renamed' : 'Category created');
        form.reset({ name: '' });
        onOpenChange(false);
      },
      onError: (error) => {
        const fields = fieldErrorsOf(error);
        fields.forEach(({ message }) => form.setError('name', { message }));
        if (fields.length === 0)
          form.setError('name', { message: describeError(error) });
      },
    });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !mutation.isPending && onOpenChange(next)}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {category ? 'Rename category' : 'New category'}
          </DialogTitle>
          <DialogDescription>
            {category
              ? 'Products keep their category; only the name changes.'
              : 'Merchants can assign active categories to products.'}
          </DialogDescription>
        </DialogHeader>
        <Form {...form}>
          <form
            noValidate
            onSubmit={(event) => void form.handleSubmit(submit)(event)}
          >
            <div className="px-6 pt-4">
              <FormField
                control={form.control}
                name="name"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Name</FormLabel>
                    <FormControl>
                      <Input autoComplete="off" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                disabled={mutation.isPending}
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </Button>
              <Button type="submit" pending={mutation.isPending}>
                {category ? 'Save name' : 'Create category'}
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  );
}
