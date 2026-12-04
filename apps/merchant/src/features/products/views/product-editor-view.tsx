'use client';

import {
  describeError,
  fieldErrorsOf,
  requestIdOf,
} from '@repo/api-client/messages';
import {
  minorToDollarsInput,
  parseDollarsToMinor,
} from '@repo/api-client/money';
import type { ManagedProductDto } from '@repo/api-client/model';
import { Breadcrumb } from '@repo/ui/components/breadcrumb';
import { Button } from '@repo/ui/components/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@repo/ui/components/card';
import { ConfirmDialog } from '@repo/ui/components/confirm-dialog';
import { PageHeader } from '@repo/ui/components/page-header';
import { Skeleton } from '@repo/ui/components/skeleton';
import { ErrorState } from '@repo/ui/components/states';
import { toast } from '@repo/ui/components/toaster';
import type { Route } from 'next';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

import { useCan, useWorkspace, workspacePath } from '@/features/workspace';

import {
  useArchiveProduct,
  useCategories,
  useCreateProduct,
  useProduct,
  usePublishProduct,
  useUpdateProduct,
} from '../api/product-queries';
import {
  ProductFormFields,
  useProductForm,
  type ProductFieldPath,
  type ProductForm,
} from '../components/product-form';
import { ProductStatusBadge } from '../components/product-status-badge';
import type {
  ProductFormInput,
  ProductFormValues,
} from '../schemas/product-schema';

const EMPTY: ProductFormInput = {
  name: '',
  sku: '',
  categoryId: '',
  price: '',
  description: '',
  images: [],
};

function toInput(product: ManagedProductDto): ProductFormInput {
  return {
    name: product.name,
    sku: product.sku,
    categoryId: product.categoryId,
    price: minorToDollarsInput(product.priceMinor),
    description: product.description,
    images: product.images.map((image) => ({
      url: image.url,
      alt: image.alt ?? '',
    })),
  };
}

function toBody(values: ProductFormValues) {
  return {
    name: values.name,
    sku: values.sku,
    categoryId: values.categoryId,
    priceMinor: parseDollarsToMinor(values.price)!,
    description: values.description,
    images: values.images.map((image) => ({
      url: image.url,
      alt: image.alt || null,
    })),
  };
}

/** Shows API field errors next to their fields, or a toast otherwise. */
function reportError(form: ProductForm, error: unknown) {
  const fields = fieldErrorsOf(error);
  for (const { path, message } of fields)
    form.setError(
      (path === 'priceMinor' ? 'price' : path) as ProductFieldPath,
      { message },
    );
  if (fields.length === 0) toast.error(describeError(error));
}

export function ProductEditorView({ productId }: { productId?: string }) {
  const { organizationId } = useWorkspace();
  const product = useProduct(organizationId, productId);
  const categories = useCategories();
  if ((productId && product.isPending) || categories.isPending)
    return <Skeleton className="h-[32rem] w-full" />;
  if (product.isError)
    return (
      <ErrorState
        description={describeError(product.error)}
        requestId={requestIdOf(product.error)}
        onRetry={() => void product.refetch()}
      />
    );
  if (categories.isError)
    return (
      <ErrorState
        description={describeError(categories.error)}
        onRetry={() => void categories.refetch()}
      />
    );
  return (
    <Editor
      organizationId={organizationId}
      product={product.data}
      categories={categories.data}
    />
  );
}

function Editor({
  organizationId,
  product,
  categories,
}: {
  organizationId: string;
  product?: ManagedProductDto;
  categories: NonNullable<ReturnType<typeof useCategories>['data']>;
}) {
  const router = useRouter();
  const canManage = useCan('product', 'manage');
  const form = useProductForm(product ? toInput(product) : EMPTY, !canManage);
  const create = useCreateProduct(organizationId);
  const update = useUpdateProduct(organizationId, product?.id ?? '');
  const publish = usePublishProduct(organizationId, product?.id ?? '');
  const archive = useArchiveProduct(organizationId, product?.id ?? '');
  const [confirm, setConfirm] = useState<'publish' | 'archive' | null>(null);

  const save = (values: ProductFormValues) => {
    if (!product) {
      create.mutate(toBody(values), {
        onSuccess: (created) => {
          toast.success('Product created as a draft');
          router.replace(
            workspacePath(organizationId, `/products/${created.id}`) as Route,
          );
        },
        onError: (error) => reportError(form, error),
      });
      return;
    }
    update.mutate(toBody(values), {
      onSuccess: () => toast.success('Product saved'),
      onError: (error) => reportError(form, error),
    });
  };

  const lifecycle = confirm === 'publish' ? publish : archive;
  const listPath = workspacePath(organizationId, '/products') as Route;
  return (
    <>
      <PageHeader
        breadcrumb={
          <Breadcrumb
            items={[
              {
                label: 'Products',
                link: <Link href={listPath}>Products</Link>,
              },
              { label: product?.name ?? 'New product' },
            ]}
          />
        }
        title={product?.name ?? 'New product'}
        actions={
          product ? <ProductStatusBadge status={product.status} /> : null
        }
      />
      <form
        noValidate
        onSubmit={(event) => void form.handleSubmit(save)(event)}
        className="grid gap-6 lg:grid-cols-[1fr_20rem] lg:items-start"
      >
        <Card>
          <CardContent>
            <ProductFormFields form={form} categories={categories} />
          </CardContent>
          {canManage ? (
            <CardFooter>
              <Button
                type="submit"
                pending={create.isPending || update.isPending}
              >
                {product ? 'Save changes' : 'Create draft'}
              </Button>
            </CardFooter>
          ) : null}
        </Card>
        <Card variant="tinted">
          <CardHeader>
            <CardTitle>Availability</CardTitle>
            <CardDescription>
              {product
                ? product.status === 'active'
                  ? 'Visible to shoppers while your store is active.'
                  : product.status === 'draft'
                    ? 'Only your team sees drafts.'
                    : 'Archived products are hidden and cannot be published again.'
                : 'New products start as drafts.'}
            </CardDescription>
          </CardHeader>
          {product && canManage && product.status !== 'archived' ? (
            <CardFooter className="flex-col items-stretch gap-2">
              {product.status === 'draft' ? (
                <Button variant="brand" onClick={() => setConfirm('publish')}>
                  Publish product
                </Button>
              ) : null}
              <Button variant="outline" onClick={() => setConfirm('archive')}>
                Archive product
              </Button>
            </CardFooter>
          ) : null}
          {!canManage ? (
            <CardFooter>
              <p className="text-xs text-muted-foreground">
                Your role can view products but not change them.
              </p>
            </CardFooter>
          ) : null}
        </Card>
      </form>
      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(open) => !open && setConfirm(null)}
        title={
          confirm === 'publish'
            ? 'Publish this product?'
            : 'Archive this product?'
        }
        description={
          confirm === 'publish'
            ? 'Shoppers can buy it while your store is active.'
            : 'It is hidden from shoppers. Existing orders are not affected.'
        }
        confirmLabel={confirm === 'publish' ? 'Publish' : 'Archive'}
        tone={confirm === 'archive' ? 'destructive' : 'default'}
        pending={lifecycle.isPending}
        onConfirm={() =>
          lifecycle.mutate(undefined, {
            onSuccess: () => {
              toast.success(
                confirm === 'publish'
                  ? 'Product published'
                  : 'Product archived',
              );
              setConfirm(null);
            },
            onError: (error) => toast.error(describeError(error)),
          })
        }
      />
    </>
  );
}
