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

import { useChangePassword } from '../api/account-queries';

interface Values {
  currentPassword: string;
  newPassword: string;
}

export function PasswordCard() {
  const change = useChangePassword();
  const form = useForm<Values>({
    defaultValues: { currentPassword: '', newPassword: '' },
  });
  const submit = (values: Values) =>
    change.mutateAsync(values).then(
      () => {
        form.reset();
        toast.success('Password changed. Other devices were signed out.');
      },
      (error: unknown) => toast.error(describeError(error)),
    );
  return (
    <Card>
      <CardHeader>
        <CardTitle>Password</CardTitle>
        <CardDescription>
          Changing your password signs out every other device.
        </CardDescription>
      </CardHeader>
      <Form {...form}>
        <form
          noValidate
          className="contents"
          onSubmit={(event) => void form.handleSubmit(submit)(event)}
        >
          <CardContent className="grid max-w-sm gap-4">
            <FormField
              control={form.control}
              name="currentPassword"
              rules={{ required: 'Enter your current password.' }}
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Current password</FormLabel>
                  <FormControl>
                    <Input
                      type="password"
                      autoComplete="current-password"
                      {...field}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="newPassword"
              rules={{
                minLength: { value: 8, message: 'Use at least 8 characters.' },
                maxLength: {
                  value: 128,
                  message: 'Use at most 128 characters.',
                },
                required: 'Choose a new password.',
              }}
              render={({ field }) => (
                <FormItem>
                  <FormLabel>New password</FormLabel>
                  <FormControl>
                    <Input
                      type="password"
                      autoComplete="new-password"
                      {...field}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          </CardContent>
          <CardFooter>
            <Button type="submit" pending={change.isPending}>
              Change password
            </Button>
          </CardFooter>
        </form>
      </Form>
    </Card>
  );
}
