import type { Meta, StoryObj } from '@storybook/react-vite';
import { useForm } from 'react-hook-form';

import { Button } from '../components/button';
import { Checkbox } from '../components/checkbox';
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '../components/form';
import { Input, Textarea } from '../components/input';
import { Label } from '../components/label';
import { RadioGroup, RadioGroupItem } from '../components/radio-group';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../components/select';
import { Switch } from '../components/switch';

const meta: Meta = { title: 'Components/Form controls' };
export default meta;

function Controls() {
  return (
    <div className="grid max-w-md gap-5">
      <div className="grid gap-1.5">
        <Label htmlFor="name">Store name</Label>
        <Input id="name" placeholder="Northwind Goods" />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="sku">SKU</Label>
        <Input
          id="sku"
          aria-invalid
          defaultValue="bad sku"
          aria-describedby="sku-error"
        />
        <p id="sku-error" className="text-xs font-medium text-danger">
          Use letters, numbers, dots, dashes or underscores.
        </p>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="disabled">Disabled</Label>
        <Input id="disabled" disabled defaultValue="Read only value" />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="description">Description</Label>
        <Textarea id="description" placeholder="What do you sell?" />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="status">Status</Label>
        <Select defaultValue="active">
          <SelectTrigger id="status">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="draft">Draft</SelectItem>
            <SelectItem value="active">Active</SelectItem>
            <SelectItem value="archived">Archived</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <div className="flex items-center gap-2">
        <Checkbox id="terms" defaultChecked />
        <Label htmlFor="terms">Email me about orders</Label>
      </div>
      <RadioGroup defaultValue="increase" aria-label="Adjustment type">
        <div className="flex items-center gap-2">
          <RadioGroupItem id="increase" value="increase" />
          <Label htmlFor="increase">Increase stock</Label>
        </div>
        <div className="flex items-center gap-2">
          <RadioGroupItem id="decrease" value="decrease" />
          <Label htmlFor="decrease">Decrease stock</Label>
        </div>
      </RadioGroup>
      <div className="flex items-center gap-2">
        <Switch id="published" defaultChecked />
        <Label htmlFor="published">Published</Label>
      </div>
    </div>
  );
}

export const AllControls: StoryObj = { render: () => <Controls /> };
export const ControlsDark: StoryObj = {
  render: () => <Controls />,
  globals: { theme: 'dark' },
};

function ValidatedForm() {
  const form = useForm<{ email: string }>({
    defaultValues: { email: 'not-an-email' },
    mode: 'onSubmit',
  });
  return (
    <Form {...form}>
      <form
        noValidate
        className="grid max-w-sm gap-4"
        onSubmit={(event) => void form.handleSubmit(() => undefined)(event)}
      >
        <FormField
          control={form.control}
          name="email"
          rules={{
            pattern: {
              value: /^\S+@\S+\.\S+$/,
              message: 'Enter a valid email address.',
            },
          }}
          render={({ field }) => (
            <FormItem>
              <FormLabel>Email</FormLabel>
              <FormControl>
                <Input type="email" autoComplete="email" {...field} />
              </FormControl>
              <FormDescription>We send order updates here.</FormDescription>
              <FormMessage />
            </FormItem>
          )}
        />
        <Button type="submit">Continue</Button>
      </form>
    </Form>
  );
}

export const WithValidation: StoryObj = {
  render: () => <ValidatedForm />,
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'Continue' }));
    await canvas.findByText('Enter a valid email address.');
  },
};
