import { defineRelations } from 'drizzle-orm';
import * as authSchema from './infrastructure/database/schema/auth.schema.js';

import { carts, cartItems } from './modules/cart/cart.tables.js';
import { merchantApplications } from './modules/onboarding/onboarding.tables.js';
import {
  categories,
  products,
  productImages,
} from './modules/catalog/catalog.tables.js';
import {
  inventoryItems,
  inventoryMovements,
  inventoryReservationEvents,
  inventoryReservations,
} from './modules/inventory/inventory.tables.js';
import {
  checkouts,
  orderItems,
  storeOrders,
} from './modules/orders/orders.tables.js';
import {
  paymentGatewayOperations,
  paymentProviderEvents,
  paymentRefunds,
  payments,
} from './modules/payments/payments.tables.js';
import {
  inboxMessages,
  outboxDeadLetterAudits,
  outboxDeliveries,
  outboxEvents,
} from './modules/messaging/messaging.tables.js';
import { stores } from './modules/stores/stores.tables.js';

/**
 * Single source of truth for Drizzle schemas and relations across the application.
 *
 * Infrastructure tables (Better Auth) remain under `infrastructure/database/schema/`,
 * while business modules own `modules/<name>/<name>.tables.ts` and compose here.
 */
export const databaseSchema = {
  ...authSchema,
  carts,
  cartItems,
  merchantApplications,
  categories,
  products,
  productImages,
  inventoryItems,
  inventoryMovements,
  inventoryReservations,
  inventoryReservationEvents,
  checkouts,
  storeOrders,
  orderItems,
  payments,
  paymentRefunds,
  paymentGatewayOperations,
  paymentProviderEvents,
  outboxEvents,
  outboxDeliveries,
  inboxMessages,
  outboxDeadLetterAudits,
  stores,
};

export const appRelations = defineRelations(databaseSchema, (r) => ({
  carts: {
    items: r.many.cartItems(),
    customer: r.one.user({ from: r.carts.userId, to: r.user.id }),
  },
  cartItems: {
    cart: r.one.carts({ from: r.cartItems.cartId, to: r.carts.id }),
    product: r.one.products({ from: r.cartItems.productId, to: r.products.id }),
  },
  inventoryItems: {
    product: r.one.products({
      from: [
        r.inventoryItems.productId,
        r.inventoryItems.organizationId,
        r.inventoryItems.storeId,
      ],
      to: [r.products.id, r.products.organizationId, r.products.storeId],
    }),
    movements: r.many.inventoryMovements(),
    reservations: r.many.inventoryReservations(),
    reservationEvents: r.many.inventoryReservationEvents(),
  },
  inventoryMovements: {
    item: r.one.inventoryItems({
      from: r.inventoryMovements.productId,
      to: r.inventoryItems.productId,
    }),
  },
  inventoryReservations: {
    item: r.one.inventoryItems({
      from: [
        r.inventoryReservations.productId,
        r.inventoryReservations.organizationId,
        r.inventoryReservations.storeId,
      ],
      to: [
        r.inventoryItems.productId,
        r.inventoryItems.organizationId,
        r.inventoryItems.storeId,
      ],
    }),
    checkout: r.one.checkouts({
      from: r.inventoryReservations.checkoutId,
      to: r.checkouts.id,
    }),
    orderItem: r.one.orderItems({
      from: r.inventoryReservations.orderItemId,
      to: r.orderItems.id,
    }),
    events: r.many.inventoryReservationEvents(),
  },
  inventoryReservationEvents: {
    reservation: r.one.inventoryReservations({
      from: r.inventoryReservationEvents.reservationId,
      to: r.inventoryReservations.id,
    }),
    item: r.one.inventoryItems({
      from: [
        r.inventoryReservationEvents.productId,
        r.inventoryReservationEvents.organizationId,
        r.inventoryReservationEvents.storeId,
      ],
      to: [
        r.inventoryItems.productId,
        r.inventoryItems.organizationId,
        r.inventoryItems.storeId,
      ],
    }),
  },
  checkouts: {
    customer: r.one.user({
      from: r.checkouts.customerUserId,
      to: r.user.id,
    }),
    storeOrders: r.many.storeOrders(),
    payment: r.one.payments({
      from: r.checkouts.id,
      to: r.payments.checkoutId,
    }),
  },
  payments: {
    checkout: r.one.checkouts({
      from: r.payments.checkoutId,
      to: r.checkouts.id,
    }),
    customer: r.one.user({
      from: r.payments.customerUserId,
      to: r.user.id,
    }),
    refund: r.one.paymentRefunds({
      from: r.payments.id,
      to: r.paymentRefunds.paymentId,
    }),
    operations: r.many.paymentGatewayOperations(),
    events: r.many.paymentProviderEvents(),
  },
  paymentRefunds: {
    payment: r.one.payments({
      from: r.paymentRefunds.paymentId,
      to: r.payments.id,
    }),
    operation: r.one.paymentGatewayOperations({
      from: [r.paymentRefunds.id, r.paymentRefunds.paymentId],
      to: [
        r.paymentGatewayOperations.refundId,
        r.paymentGatewayOperations.paymentId,
      ],
    }),
  },
  paymentGatewayOperations: {
    payment: r.one.payments({
      from: r.paymentGatewayOperations.paymentId,
      to: r.payments.id,
    }),
    refund: r.one.paymentRefunds({
      from: [
        r.paymentGatewayOperations.refundId,
        r.paymentGatewayOperations.paymentId,
      ],
      to: [r.paymentRefunds.id, r.paymentRefunds.paymentId],
    }),
  },
  paymentProviderEvents: {
    payment: r.one.payments({
      from: r.paymentProviderEvents.paymentId,
      to: r.payments.id,
    }),
  },
  outboxEvents: {
    deliveries: r.many.outboxDeliveries(),
  },
  outboxDeliveries: {
    event: r.one.outboxEvents({
      from: r.outboxDeliveries.eventId,
      to: r.outboxEvents.id,
    }),
    audits: r.many.outboxDeadLetterAudits(),
  },
  inboxMessages: {
    event: r.one.outboxEvents({
      from: r.inboxMessages.eventId,
      to: r.outboxEvents.id,
    }),
    delivery: r.one.outboxDeliveries({
      from: r.inboxMessages.deliveryId,
      to: r.outboxDeliveries.id,
    }),
  },
  outboxDeadLetterAudits: {
    delivery: r.one.outboxDeliveries({
      from: r.outboxDeadLetterAudits.deliveryId,
      to: r.outboxDeliveries.id,
    }),
  },
  storeOrders: {
    checkout: r.one.checkouts({
      from: r.storeOrders.checkoutId,
      to: r.checkouts.id,
    }),
    store: r.one.stores({
      from: [r.storeOrders.storeId, r.storeOrders.organizationId],
      to: [r.stores.id, r.stores.organizationId],
    }),
    items: r.many.orderItems(),
  },
  orderItems: {
    storeOrder: r.one.storeOrders({
      from: [
        r.orderItems.storeOrderId,
        r.orderItems.checkoutId,
        r.orderItems.organizationId,
        r.orderItems.storeId,
      ],
      to: [
        r.storeOrders.id,
        r.storeOrders.checkoutId,
        r.storeOrders.organizationId,
        r.storeOrders.storeId,
      ],
    }),
    product: r.one.products({
      from: [
        r.orderItems.productId,
        r.orderItems.organizationId,
        r.orderItems.storeId,
      ],
      to: [r.products.id, r.products.organizationId, r.products.storeId],
    }),
  },
  stores: {
    products: r.many.products(),
    organization: r.one.organization({
      from: r.stores.organizationId,
      to: r.organization.id,
    }),
    owner: r.one.user({ from: r.stores.ownerUserId, to: r.user.id }),
  },
  categories: { products: r.many.products() },
  products: {
    store: r.one.stores({
      from: [r.products.storeId, r.products.organizationId],
      to: [r.stores.id, r.stores.organizationId],
    }),
    category: r.one.categories({
      from: r.products.categoryId,
      to: r.categories.id,
    }),
    images: r.many.productImages(),
  },
  productImages: {
    product: r.one.products({
      from: r.productImages.productId,
      to: r.products.id,
    }),
  },
  user: {
    sessions: r.many.session(),
    accounts: r.many.account(),
    members: r.many.member(),
    invitations: r.many.invitation(),
  },
  session: {
    user: r.one.user({
      from: r.session.userId,
      to: r.user.id,
    }),
  },
  account: {
    user: r.one.user({
      from: r.account.userId,
      to: r.user.id,
    }),
  },
  organization: {
    members: r.many.member(),
    invitations: r.many.invitation(),
  },
  member: {
    organization: r.one.organization({
      from: r.member.organizationId,
      to: r.organization.id,
    }),
    user: r.one.user({
      from: r.member.userId,
      to: r.user.id,
    }),
  },
  invitation: {
    organization: r.one.organization({
      from: r.invitation.organizationId,
      to: r.organization.id,
    }),
    inviter: r.one.user({
      from: r.invitation.inviterId,
      to: r.user.id,
    }),
  },
}));
