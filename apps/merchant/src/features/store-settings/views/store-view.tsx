'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import {
  describeError,
  fieldErrorsOf,
  requestIdOf,
} from '@repo/api-client/messages';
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
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@repo/ui/components/form';
import { Input, Textarea } from '@repo/ui/components/input';
import { PageHeader } from '@repo/ui/components/page-header';
import { Skeleton } from '@repo/ui/components/skeleton';
import { ErrorState } from '@repo/ui/components/states';
import { toast } from '@repo/ui/components/toaster';
import { useState } from 'react';
import { useForm, type Path } from 'react-hook-form';
import { z } from 'zod';
import {
  organizationStoreControllerUpdateV1BodyDescriptionMax as DESCRIPTION_MAX,
  organizationStoreControllerUpdateV1BodyDescriptionMin as DESCRIPTION_MIN,
  organizationStoreControllerUpdateV1BodyNameMax as NAME_MAX,
  organizationStoreControllerUpdateV1BodyNameMin as NAME_MIN,
} from '@repo/api-client/schemas/store-management';

import { useCan, useWorkspace } from '@/features/workspace';

import {
  usePublishStore,
  useStore,
  useUpdateStore,
} from '../api/store-queries';
import { StoreStatus } from '../components/store-status';

// Limits from the generated API contract; the API enforces them.
const profileSchema = z.object({
  name: z
    .string()
    .trim()
    .min(NAME_MIN, `Use at least ${NAME_MIN} characters.`)
    .max(NAME_MAX, `Use at most ${NAME_MAX} characters.`),
  description: z
    .string()
    .trim()
    .min(DESCRIPTION_MIN, `Use at least ${DESCRIPTION_MIN} characters.`)
    .max(DESCRIPTION_MAX, `Use at most ${DESCRIPTION_MAX} characters.`),
});
type ProfileValues = z.infer<typeof profileSchema>;

export function StoreView() {
  const { organizationId } = useWorkspace();
  const store = useStore(organizationId);
  const canEdit = useCan('store', 'update');
  const canPublish = useCan('store', 'publish');
  const update = useUpdateStore(organizationId);
  const publish = usePublishStore(organizationId);
  const [confirmPublish, setConfirmPublish] = useState(false);
  // defaultValues keep the inputs controlled until `values` arrives from the API.
  const form = useForm<ProfileValues>({
    resolver: zodResolver(profileSchema),
    defaultValues: { name: '', description: '' },
    values: store.data
      ? { name: store.data.name, description: store.data.description }
      : undefined,
  });

  if (store.isPending) return <Skeleton className="h-96 w-full" />;
  if (store.isError)
    return (
      <ErrorState
        description={describeError(store.error)}
        requestId={requestIdOf(store.error)}
        onRetry={() => void store.refetch()}
      />
    );
  const data = store.data;

  const save = (values: ProfileValues) =>
    update.mutate(values, {
      onSuccess: () => toast.success('Store profile saved'),
      onError: (error) => {
        const fields = fieldErrorsOf(error);
        fields.forEach(({ path, message }) =>
          form.setError(path as Path<ProfileValues>, { message }),
        );
        if (fields.length === 0) toast.error(describeError(error));
      },
    });

  return (
    <>
      <PageHeader
        title="Store"
        description="How your store appears to shoppers."
      />
      <div className="grid gap-6 lg:grid-cols-[1fr_20rem]">
        <Card>
          <CardHeader>
            <CardTitle>Profile</CardTitle>
            <CardDescription>
              {canEdit
                ? 'Name and description shown on your store page.'
                : 'Only owners and admins can edit the profile.'}
            </CardDescription>
          </CardHeader>
          <Form {...form}>
            <form
              noValidate
              className="contents"
              onSubmit={(event) => void form.handleSubmit(save)(event)}
            >
              <CardContent className="grid gap-5">
                <FormField
                  control={form.control}
                  name="name"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Store name</FormLabel>
                      <FormControl>
                        <Input disabled={!canEdit} {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="description"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Description</FormLabel>
                      <FormControl>
                        <Textarea rows={5} disabled={!canEdit} {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </CardContent>
              {canEdit ? (
                <CardFooter>
                  <Button type="submit" pending={update.isPending}>
                    Save profile
                  </Button>
                </CardFooter>
              ) : null}
            </form>
          </Form>
        </Card>
        <Card variant="tinted">
          <CardHeader>
            <CardTitle>Status</CardTitle>
          </CardHeader>
          <CardContent>
            <StoreStatus store={data} />
          </CardContent>
          {data.status === 'draft' && canPublish ? (
            <CardFooter>
              <Button variant="brand" onClick={() => setConfirmPublish(true)}>
                Publish store
              </Button>
            </CardFooter>
          ) : null}
          {data.status === 'draft' && !canPublish ? (
            <CardFooter>
              <p className="text-xs text-muted-foreground">
                Only the owner can publish the store.
              </p>
            </CardFooter>
          ) : null}
        </Card>
      </div>
      <ConfirmDialog
        open={confirmPublish}
        onOpenChange={setConfirmPublish}
        title="Publish your store?"
        description="Shoppers can then find your store and buy its active products."
        confirmLabel="Publish store"
        pending={publish.isPending}
        onConfirm={() =>
          publish.mutate(undefined, {
            onSuccess: () => {
              setConfirmPublish(false);
              toast.success('Your store is live');
            },
            onError: (error) => toast.error(describeError(error)),
          })
        }
      />
    </>
  );
}
