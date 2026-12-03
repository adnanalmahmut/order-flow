import type { Meta, StoryObj } from '@storybook/react-vite';
import { ChevronLeft } from 'lucide-react';
import { useState } from 'react';

import { Button } from '../components/button';
import { ConfirmDialog } from '../components/confirm-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../components/dropdown-menu';
import { Input } from '../components/input';
import { Label } from '../components/label';
import {
  ModalBlock,
  ModalBlockBody,
  ModalBlockFooter,
  ModalBlockHeader,
} from '../components/modal-block';
import { Popover, PopoverContent, PopoverTrigger } from '../components/popover';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '../components/sheet';
import { Tooltip } from '../components/tooltip';

const meta: Meta = { title: 'Components/Overlays' };
export default meta;

function SignInModal() {
  const [open, setOpen] = useState(true);
  return (
    <>
      <Button onClick={() => setOpen(true)}>Sign in</Button>
      <ModalBlock open={open} onOpenChange={setOpen} size="sm">
        <ModalBlockHeader
          title="Sign in"
          description="Welcome back. Sign in to see your cart and orders."
          leadingAction={
            <Button variant="ghost" size="icon-sm" aria-label="Back">
              <ChevronLeft aria-hidden="true" />
            </Button>
          }
        />
        <ModalBlockBody>
          <form
            className="grid gap-4"
            id="sign-in"
            onSubmit={(event) => event.preventDefault()}
          >
            <div className="grid gap-1.5">
              <Label htmlFor="modal-email">Email</Label>
              <Input id="modal-email" type="email" autoComplete="email" />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="modal-password">Password</Label>
              <Input
                id="modal-password"
                type="password"
                autoComplete="current-password"
              />
            </div>
          </form>
        </ModalBlockBody>
        <ModalBlockFooter actionsLayout="full">
          <Button type="submit" form="sign-in">
            Sign in
          </Button>
          <Button variant="link">Forgot password?</Button>
        </ModalBlockFooter>
      </ModalBlock>
    </>
  );
}

export const ModalBlockOpen: StoryObj = { render: () => <SignInModal /> };
export const ModalBlockDark: StoryObj = {
  render: () => <SignInModal />,
  globals: { theme: 'dark' },
};

function Confirm() {
  const [open, setOpen] = useState(true);
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={setOpen}
      title="Archive this product?"
      description="Archived products are hidden from the storefront. Existing orders are not affected."
      confirmLabel="Archive product"
      tone="destructive"
      onConfirm={() => setOpen(false)}
    />
  );
}

export const ConfirmDialogOpen: StoryObj = { render: () => <Confirm /> };

export const SheetOpen: StoryObj = {
  render: () => (
    <Sheet defaultOpen>
      <SheetTrigger asChild>
        <Button variant="outline">Open filters</Button>
      </SheetTrigger>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>Filters</SheetTitle>
          <SheetDescription>Narrow the product list.</SheetDescription>
        </SheetHeader>
      </SheetContent>
    </Sheet>
  ),
};

export const DropdownMenuOpen: StoryObj = {
  render: () => (
    <DropdownMenu defaultOpen>
      <DropdownMenuTrigger asChild>
        <Button variant="outline">Actions</Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuLabel>Product</DropdownMenuLabel>
        <DropdownMenuItem>Edit</DropdownMenuItem>
        <DropdownMenuItem>Publish</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive">Archive</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  ),
};

export const PopoverAndTooltip: StoryObj = {
  render: () => (
    <div className="flex flex-wrap items-center gap-3">
      <Popover defaultOpen>
        <PopoverTrigger asChild>
          <Button variant="ghost">Details</Button>
        </PopoverTrigger>
        <PopoverContent aria-label="Stock details">
          Reserved stock is held by pending checkouts.
        </PopoverContent>
      </Popover>
      <Tooltip content="Copies the order ID">
        <Button variant="ghost">Copy ID</Button>
      </Tooltip>
    </div>
  ),
};
