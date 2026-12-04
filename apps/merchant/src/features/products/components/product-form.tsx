'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import type { CategoryDto } from '@repo/api-client/model';
import { Button } from '@repo/ui/components/button';
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@repo/ui/components/form';
import { Input, Textarea } from '@repo/ui/components/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@repo/ui/components/select';
import { Plus, Trash2 } from 'lucide-react';
import type { ReactNode } from 'react';
import {
  useFieldArray,
  useForm,
  type Path,
  type UseFormReturn,
} from 'react-hook-form';

import {
  IMAGES_MAX,
  productSchema,
  type ProductFormInput,
  type ProductFormValues,
} from '../schemas/product-schema';

export type ProductForm = UseFormReturn<
  ProductFormInput,
  unknown,
  ProductFormValues
>;
export type ProductFieldPath = Path<ProductFormInput>;

export function useProductForm(
  defaults: ProductFormInput,
  readOnly: boolean,
): ProductForm {
  return useForm<ProductFormInput, unknown, ProductFormValues>({
    resolver: zodResolver(productSchema),
    values: defaults,
    disabled: readOnly,
  });
}

export function ProductFormFields({
  form,
  categories,
  actions,
}: {
  form: ProductForm;
  categories: CategoryDto[];
  actions?: ReactNode;
}) {
  const images = useFieldArray({ control: form.control, name: 'images' });
  const disabled = form.formState.disabled;
  return (
    <Form {...form}>
      <div className="grid gap-5">
        <FormField
          control={form.control}
          name="name"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Name</FormLabel>
              <FormControl>
                <Input {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <div className="grid gap-5 sm:grid-cols-3">
          <FormField
            control={form.control}
            name="sku"
            render={({ field }) => (
              <FormItem>
                <FormLabel>SKU</FormLabel>
                <FormControl>
                  <Input className="font-mono uppercase" {...field} />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name="price"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Price (USD)</FormLabel>
                <FormControl>
                  <Input inputMode="decimal" placeholder="0.00" {...field} />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name="categoryId"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Category</FormLabel>
                <Select
                  value={field.value}
                  onValueChange={field.onChange}
                  disabled={disabled}
                >
                  <FormControl>
                    <SelectTrigger>
                      <SelectValue placeholder="Choose a category" />
                    </SelectTrigger>
                  </FormControl>
                  <SelectContent>
                    {categories.map((category) => (
                      <SelectItem key={category.id} value={category.id}>
                        {category.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <FormMessage />
              </FormItem>
            )}
          />
        </div>
        <FormField
          control={form.control}
          name="description"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Description</FormLabel>
              <FormControl>
                <Textarea rows={5} {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <fieldset className="grid gap-3">
          <legend className="text-sm font-medium">Images</legend>
          <p className="text-xs text-muted-foreground">
            Links to images hosted on https. Uploading files is not available.
          </p>
          {images.fields.map((image, index) => (
            <div
              key={image.id}
              className="grid items-start gap-3 rounded-sm border p-3 sm:grid-cols-[1fr_14rem_auto]"
            >
              <FormField
                control={form.control}
                name={`images.${index}.url`}
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Image {index + 1} link</FormLabel>
                    <FormControl>
                      <Input type="url" placeholder="https://" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name={`images.${index}.alt`}
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Description for screen readers</FormLabel>
                    <FormControl>
                      <Input {...field} />
                    </FormControl>
                    <FormDescription className="sr-only">
                      Optional
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <Button
                variant="ghost"
                size="icon"
                className="sm:mt-6"
                aria-label={`Remove image ${index + 1}`}
                disabled={disabled}
                onClick={() => images.remove(index)}
              >
                <Trash2 aria-hidden="true" />
              </Button>
            </div>
          ))}
          {!disabled && images.fields.length < IMAGES_MAX ? (
            <div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => images.append({ url: '', alt: '' })}
              >
                <Plus aria-hidden="true" /> Add image
              </Button>
            </div>
          ) : null}
          {images.fields.length === 0 ? (
            <p className="text-xs text-muted-foreground">No images yet.</p>
          ) : null}
        </fieldset>
        {actions}
      </div>
    </Form>
  );
}
