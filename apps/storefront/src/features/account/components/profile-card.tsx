'use client';

import { describeError } from '@repo/api-client/messages';
import { Button } from '@repo/ui/components/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@repo/ui/components/card';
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

import { useUpdateName } from '../api/account-queries';

export function ProfileCard({ name, email }: { name: string; email: string }) {
  const update = useUpdateName();
  const form = useForm<{ name: string }>({ defaultValues: { name } });
  return (
    <Card>
      <CardHeader>
        <CardTitle>Profile</CardTitle>
        <CardDescription>
          Signed in as {email}. Email changes are not available.
        </CardDescription>
      </CardHeader>
      <Form {...form}>
        <form
          noValidate
          className="contents"
          onSubmit={(event) =>
            void form.handleSubmit(({ name: next }) =>
              update.mutateAsync(next.trim()).then(
                () => toast.success('Profile updated'),
                (error: unknown) => toast.error(describeError(error)),
              ),
            )(event)
          }
        >
          <CardContent>
            <FormField
              control={form.control}
              name="name"
              rules={{
                validate: (value) =>
                  (value.trim().length > 0 && value.trim().length <= 100) ||
                  'Enter a name of up to 100 characters.',
              }}
              render={({ field }) => (
                <FormItem className="max-w-sm">
                  <FormLabel>Full name</FormLabel>
                  <FormControl>
                    <Input autoComplete="name" {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          </CardContent>
          <CardFooter>
            <Button type="submit" pending={update.isPending}>
              Save
            </Button>
          </CardFooter>
        </form>
      </Form>
    </Card>
  );
}
