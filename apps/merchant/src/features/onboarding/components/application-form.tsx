'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { describeError, fieldErrorsOf } from '@repo/api-client/messages';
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
import { useState } from 'react';
import { useForm, type Path } from 'react-hook-form';

import { useSubmitApplication } from '../api/application-queries';
import {
  applicationSchema,
  type ApplicationValues,
} from '../schemas/application-schema';
import { COUNTRIES } from './countries';

export function ApplicationForm({ onSubmitted }: { onSubmitted?: () => void }) {
  const submit = useSubmitApplication();
  const [error, setError] = useState<string | null>(null);
  const form = useForm<ApplicationValues>({
    resolver: zodResolver(applicationSchema),
    defaultValues: {
      proposedStoreName: '',
      businessDescription: '',
      contactPhone: '',
      countryCode: '',
    },
  });

  const onSubmit = (values: ApplicationValues) => {
    setError(null);
    submit.mutate(values, {
      onSuccess: () => onSubmitted?.(),
      onError: (failure) => {
        const fields = fieldErrorsOf(failure);
        fields.forEach(({ path, message }) =>
          form.setError(path as Path<ApplicationValues>, { message }),
        );
        if (fields.length === 0) setError(describeError(failure));
      },
    });
  };

  return (
    <Form {...form}>
      <form
        noValidate
        className="grid gap-5"
        onSubmit={(event) => void form.handleSubmit(onSubmit)(event)}
      >
        {error ? (
          <p
            role="alert"
            className="rounded-sm bg-danger-surface px-3 py-2 text-sm text-danger"
          >
            {error}
          </p>
        ) : null}
        <FormField
          control={form.control}
          name="proposedStoreName"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Store name</FormLabel>
              <FormControl>
                <Input autoComplete="organization" {...field} />
              </FormControl>
              <FormDescription>
                Shown to shoppers. You can change it later.
              </FormDescription>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="businessDescription"
          render={({ field }) => (
            <FormItem>
              <FormLabel>What do you sell?</FormLabel>
              <FormControl>
                <Textarea rows={4} {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <div className="grid gap-5 sm:grid-cols-2">
          <FormField
            control={form.control}
            name="contactPhone"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Contact phone</FormLabel>
                <FormControl>
                  <Input
                    type="tel"
                    autoComplete="tel"
                    placeholder="+14155550101"
                    {...field}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name="countryCode"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Country</FormLabel>
                <Select value={field.value} onValueChange={field.onChange}>
                  <FormControl>
                    <SelectTrigger>
                      <SelectValue placeholder="Choose a country" />
                    </SelectTrigger>
                  </FormControl>
                  <SelectContent className="max-h-72">
                    {COUNTRIES.map((country) => (
                      <SelectItem key={country.code} value={country.code}>
                        {country.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <FormMessage />
              </FormItem>
            )}
          />
        </div>
        <div>
          <Button type="submit" pending={submit.isPending}>
            Submit application
          </Button>
        </div>
      </form>
    </Form>
  );
}
