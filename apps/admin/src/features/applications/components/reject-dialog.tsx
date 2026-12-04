'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { describeError, fieldErrorsOf } from '@repo/api-client/messages';
import {
  applicationAdminControllerRejectV1BodyRejectionReasonMax as REASON_MAX,
  applicationAdminControllerRejectV1BodyRejectionReasonMin as REASON_MIN,
} from '@repo/api-client/schemas/merchant-application-administration';
import { ConfirmDialog } from '@repo/ui/components/confirm-dialog';
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@repo/ui/components/form';
import { Textarea } from '@repo/ui/components/input';
import { toast } from '@repo/ui/components/toaster';
import { useForm } from 'react-hook-form';
import { z } from 'zod';

import { useRejectApplication } from '../api/application-queries';

const schema = z.object({
  rejectionReason: z
    .string()
    .trim()
    .min(REASON_MIN, `Use at least ${REASON_MIN} characters.`)
    .max(REASON_MAX, `Use at most ${REASON_MAX} characters.`),
});
type Values = z.infer<typeof schema>;

export function RejectDialog({
  applicationId,
  open,
  onOpenChange,
}: {
  applicationId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const reject = useRejectApplication(applicationId);
  const form = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { rejectionReason: '' },
  });
  const submit = form.handleSubmit((values) =>
    reject.mutate(values.rejectionReason, {
      onSuccess: () => {
        onOpenChange(false);
        form.reset();
        toast.success('Application rejected');
      },
      onError: (error) => {
        const fields = fieldErrorsOf(error);
        fields.forEach(({ message }) =>
          form.setError('rejectionReason', { message }),
        );
        if (fields.length === 0) toast.error(describeError(error));
      },
    }),
  );
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Reject this application?"
      description="The applicant sees your reason and can submit a new application."
      confirmLabel="Reject application"
      tone="destructive"
      pending={reject.isPending}
      onConfirm={() => void submit()}
    >
      <Form {...form}>
        <form noValidate onSubmit={(event) => void submit(event)}>
          <FormField
            control={form.control}
            name="rejectionReason"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Reason</FormLabel>
                <FormControl>
                  <Textarea rows={4} {...field} />
                </FormControl>
                <FormDescription>Shown to the applicant.</FormDescription>
                <FormMessage />
              </FormItem>
            )}
          />
        </form>
      </Form>
    </ConfirmDialog>
  );
}
