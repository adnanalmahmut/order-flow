import type { Meta, StoryObj } from '@storybook/react-vite';

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '../components/accordion';
import { FilterPills } from '../components/filter-pills';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/tabs';
import { ThemeToggle } from '../theme/theme-toggle';

const meta: Meta = { title: 'Components/Navigation' };
export default meta;

function Navigation() {
  return (
    <div className="grid max-w-xl gap-8">
      <Tabs defaultValue="all">
        <TabsList aria-label="Order status">
          <TabsTrigger value="all">All</TabsTrigger>
          <TabsTrigger value="pending">Pending payment</TabsTrigger>
          <TabsTrigger value="confirmed">Confirmed</TabsTrigger>
        </TabsList>
        <TabsContent value="all">All orders.</TabsContent>
        <TabsContent value="pending">Orders awaiting payment.</TabsContent>
        <TabsContent value="confirmed">Paid orders.</TabsContent>
      </Tabs>
      <Tabs defaultValue="profile">
        <TabsList variant="line" aria-label="Store settings">
          <TabsTrigger value="profile">Profile</TabsTrigger>
          <TabsTrigger value="status">Status</TabsTrigger>
        </TabsList>
        <TabsContent value="profile">Store profile.</TabsContent>
        <TabsContent value="status">Publishing status.</TabsContent>
      </Tabs>
      <Accordion type="single" collapsible defaultValue="returns">
        <AccordionItem value="returns">
          <AccordionTrigger>Can I cancel an order?</AccordionTrigger>
          <AccordionContent>
            You can cancel while payment is pending.
          </AccordionContent>
        </AccordionItem>
        <AccordionItem value="stores">
          <AccordionTrigger>
            Can one order include several stores?
          </AccordionTrigger>
          <AccordionContent>
            Yes. Each store receives its own part of the order.
          </AccordionContent>
        </AccordionItem>
      </Accordion>
      <FilterPills
        label="Filter by status"
        value="confirmed"
        onChange={() => undefined}
        options={[
          { value: 'all', label: 'All' },
          { value: 'confirmed', label: 'Confirmed' },
          { value: 'cancelled', label: 'Cancelled' },
        ]}
      />
      <ThemeToggle />
    </div>
  );
}

export const Light: StoryObj = { render: () => <Navigation /> };
export const Dark: StoryObj = {
  render: () => <Navigation />,
  globals: { theme: 'dark' },
};
