import type { Meta, StoryObj } from '@storybook/react-vite';
import { ArrowRight, Plus, Trash2 } from 'lucide-react';

import { Button } from '../components/button';

const meta: Meta<typeof Button> = {
  title: 'Components/Button',
  component: Button,
  args: { children: 'Save changes' },
};
export default meta;
type Story = StoryObj<typeof Button>;

export const Primary: Story = {};

function Gallery() {
  return (
    <div className="grid gap-6">
      <div className="flex flex-wrap items-center gap-3">
        <Button>Primary</Button>
        <Button variant="secondary">Secondary</Button>
        <Button variant="outline">Outline</Button>
        <Button variant="ghost">Ghost</Button>
        <Button variant="destructive">
          <Trash2 aria-hidden="true" /> Delete
        </Button>
        <Button variant="link">Link</Button>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="brand" size="lg">
          Start shopping <ArrowRight aria-hidden="true" />
        </Button>
        <Button size="sm">Small</Button>
        <Button size="lg">Large</Button>
        <Button size="icon" aria-label="Add item">
          <Plus aria-hidden="true" />
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-3 rounded-md bg-brand p-4">
        <Button variant="yellow" arrow>
          Apply to sell
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="brand" arrow size="sm">
          Small call to action
        </Button>
        <Button variant="brand" arrow>
          Browse products
        </Button>
        <Button variant="outline" arrow>
          See all stores
        </Button>
        <Button asChild variant="brand" arrow size="lg">
          <a href="#products">Call to action link</a>
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button pending>Saving</Button>
        <Button disabled>Disabled</Button>
        <Button asChild variant="outline">
          <a href="#orders">As a link</a>
        </Button>
      </div>
    </div>
  );
}

export const AllVariants: Story = { render: () => <Gallery /> };
export const AllVariantsDark: Story = {
  render: () => <Gallery />,
  globals: { theme: 'dark' },
};
