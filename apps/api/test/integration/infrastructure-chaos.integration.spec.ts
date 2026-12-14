import { randomUUID } from 'node:crypto';
import { accessSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import {
  createConnection,
  createServer,
  type Server,
  type Socket,
} from 'node:net';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { ConflictException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Redis } from 'ioredis';
import { Pool } from 'pg';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { appRelations } from '../../src/database.schema.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { runTransactionWithRetry } from '../../src/infrastructure/database/transaction-retry.js';
import {
  member,
  organization,
  user,
} from '../../src/infrastructure/database/schema/auth.schema.js';
import { QueueProducerService } from '../../src/infrastructure/queue/queue-producer.service.js';
import { QueueWorkerFactory } from '../../src/infrastructure/queue/queue-worker.factory.js';
import { COMMERCE_EVENTS_QUEUE } from '../../src/infrastructure/queue/queue.constants.js';
import { buildDeterministicJobId } from '../../src/infrastructure/queue/queue.contracts.js';
import {
  categories,
  products,
} from '../../src/modules/catalog/catalog.tables.js';
import { inventoryItems } from '../../src/modules/inventory/inventory.tables.js';
import { DeadLetterService } from '../../src/modules/messaging/dead-letter.service.js';
import { MessagingRepository } from '../../src/modules/messaging/messaging.repository.js';
import {
  inboxMessages,
  outboxDeliveries,
  outboxEvents,
} from '../../src/modules/messaging/messaging.tables.js';
import { OutboxRelayService } from '../../src/modules/messaging/outbox-relay.service.js';
import { checkouts } from '../../src/modules/orders/orders.tables.js';
import { PaymentReconciliationService } from '../../src/modules/payments/payment-reconciliation.service.js';
import { PaymentsService } from '../../src/modules/payments/payments.service.js';
import {
  paymentGatewayOperations,
  payments,
} from '../../src/modules/payments/payments.tables.js';
import { stores } from '../../src/modules/stores/stores.tables.js';
import { WorkerModule } from '../../src/worker.module.js';
import {
  getFreePort,
  MAIN_DIST,
  type ManagedChild,
  spawnManagedNode,
  stopManagedChild,
  waitUntil,
  WORKER_DIST,
} from '../support/managed-process.js';
import { SimulatedGatewayHttpServer } from '../support/simulated-gateway-server.js';

const TRUSTED_ORIGIN = 'http://localhost:3000';

class TcpFaultProxy {
  private server: Server | null = null;
  private readonly connections = new Set<Socket>();
  private suspended = false;

  constructor(
    readonly port: number,
    private readonly targetHost: string,
    private readonly targetPort: number,
  ) {}

  async start(): Promise<void> {
    if (this.server) return;
    this.suspended = false;
    await new Promise<void>((resolveStart, reject) => {
      const server = createServer((client) => {
        if (this.suspended) {
          client.destroy();
          return;
        }
        const upstream = createConnection({
          host: this.targetHost,
          port: this.targetPort,
        });
        this.connections.add(client);
        this.connections.add(upstream);
        const cleanup = () => {
          this.connections.delete(client);
          this.connections.delete(upstream);
          client.destroy();
          upstream.destroy();
        };
        client.on('error', cleanup);
        upstream.on('error', cleanup);
        client.on('close', cleanup);
        upstream.on('close', cleanup);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      server.once('error', reject);
      server.listen(this.port, '127.0.0.1', () => {
        this.server = server;
        resolveStart();
      });
    });
  }

  async suspend(): Promise<void> {
    this.suspended = true;
    for (const sock of this.connections) {
      sock.destroy();
    }
    this.connections.clear();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolveClose) =>
        srv.close(() => resolveClose()),
      );
    }
  }

  async resume(): Promise<void> {
    await this.start();
  }
}

async function waitForApiLive(managed: ManagedChild, baseUrl: string) {
  await waitUntil(
    async () => {
      if (managed.process.exitCode !== null) {
        throw new Error(
          `${managed.label} exited prematurely (${managed.process.exitCode}):\n${managed.stderr.join('\n')}`,
        );
      }
      try {
        const res = await fetch(`${baseUrl}/api/health/live`);
        return res.status === 200;
      } catch {
        return false;
      }
    },
    20_000,
    `${managed.label} live`,
  );
}

async function waitForWorkerStarted(managed: ManagedChild) {
  await waitUntil(
    async () => {
      if (managed.process.exitCode !== null) {
        throw new Error(
          `${managed.label} exited prematurely (${managed.process.exitCode}):\n${managed.stderr.join('\n')}`,
        );
      }
      return managed.stdout.some((line) =>
        line.includes('worker_consumers_started'),
      );
    },
    20_000,
    `${managed.label} consumers started`,
  );
}

describe('Infrastructure & distributed chaos verification', () => {
  const originalEnv = { ...process.env };
  let pool: Pool;
  let db: Database;
  let simServer: SimulatedGatewayHttpServer;
  let simUrl: string;
  let redisUrl: string;
  let mailDir: string;

  beforeAll(async () => {
    for (const artifact of [MAIN_DIST, WORKER_DIST]) {
      accessSync(artifact);
    }
    pool = new Pool({ connectionString: process.env.DATABASE_URL! });
    db = drizzle({ client: pool, relations: appRelations });
    redisUrl = process.env.REDIS_URL!;
    simServer = new SimulatedGatewayHttpServer('sim_chaos');
    simUrl = await simServer.start();
    mailDir = await mkdtemp(resolve(tmpdir(), 'orderflow-chaos-mail-'));
  }, 30_000);

  afterAll(async () => {
    process.env = { ...originalEnv };
    await simServer?.close();
    await pool?.end();
    if (mailDir) {
      await rm(mailDir, { recursive: true, force: true });
    }
  }, 30_000);

  beforeEach(async () => {
    simServer.setDelayMs(0);
    simServer.setTransportOutage(false);
    simServer.setRequestHook(null);
    await pool.query(
      `TRUNCATE inbox_messages, outbox_dead_letter_audits, outbox_deliveries, outbox_events, payment_provider_events, payment_gateway_operations, payment_refunds, payments, inventory_reservation_events, inventory_reservations, order_items, store_orders, checkouts, cart_items, carts CASCADE`,
    );
  });

  async function seedCatalogAndCustomer(stock = 10) {
    const customerId = `cust-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    const orgId = `org-${randomUUID()}`;
    const storeId = randomUUID();
    const categoryId = randomUUID();
    const productId = randomUUID();
    const checkoutId = randomUUID();

    await db.transaction(async (tx) => {
      await tx.insert(user).values([
        {
          id: customerId,
          name: 'Buyer',
          email: `${customerId}@chaos.test`,
          emailVerified: true,
        },
        {
          id: ownerId,
          name: 'Owner',
          email: `${ownerId}@chaos.test`,
          emailVerified: true,
        },
      ]);
      await tx.insert(organization).values({
        id: orgId,
        name: 'Chaos Org',
        slug: `chaos-${orgId.slice(0, 8)}`,
        createdAt: new Date(),
      });
      await tx.insert(member).values({
        id: randomUUID(),
        userId: ownerId,
        organizationId: orgId,
        role: 'owner',
        createdAt: new Date(),
      });
      await tx.insert(stores).values({
        id: storeId,
        ownerUserId: ownerId,
        organizationId: orgId,
        name: 'Chaos Store',
        slug: `store-${storeId.slice(0, 8)}`,
        description: 'Chaos test store',
        status: 'active',
      });
      await tx.insert(categories).values({
        id: categoryId,
        name: `Cat-${categoryId.slice(0, 8)}`,
      });
      await tx.insert(products).values({
        id: productId,
        storeId,
        organizationId: orgId,
        categoryId,
        sku: `SKU-${productId.slice(0, 8)}`,
        name: 'Chaos Widget',
        slug: `widget-${productId.slice(0, 8)}`,
        description: 'Widget',
        priceMinor: 2_000,
        status: 'active',
      });
      await tx.insert(inventoryItems).values({
        productId,
        organizationId: orgId,
        storeId,
        onHand: stock,
        reserved: 0,
      });
      await tx.insert(checkouts).values({
        id: checkoutId,
        customerUserId: customerId,
        sourceCartId: randomUUID(),
        sourceCartRevision: 1,
        idempotencyKey: randomUUID(),
        requestFingerprint: `fp-${randomUUID()}`,
        totalAmountMinor: 2_000,
        currency: 'USD',
        status: 'pending_payment',
        reservationExpiresAt: new Date(Date.now() + 900_000),
      });
    });

    return { customerId, ownerId, orgId, storeId, productId, checkoutId };
  }

  it('fails closed on rate-limited and auth routes during application Redis outage while keeping liveness 200 and queue Redis unaffected, then recovers', async () => {
    const parsedRedis = new URL(redisUrl);
    const appRedisProxyPort = await getFreePort();
    const appRedisProxy = new TcpFaultProxy(
      appRedisProxyPort,
      parsedRedis.hostname,
      Number(parsedRedis.port || 6379),
    );
    await appRedisProxy.start();

    const appRedisUrl = new URL(redisUrl);
    appRedisUrl.hostname = '127.0.0.1';
    appRedisUrl.port = String(appRedisProxyPort);

    const apiPort = await getFreePort();
    const apiUrl = `http://127.0.0.1:${apiPort}`;
    const queuePrefix = `orderflow_appredis_${randomUUID().slice(0, 8)}`;

    const apiProc = spawnManagedNode('chaos-api', MAIN_DIST, {
      NODE_ENV: 'development',
      LOG_LEVEL: 'warn',
      PORT: String(apiPort),
      APP_URL: apiUrl,
      DATABASE_URL: process.env.DATABASE_URL!,
      REDIS_URL: appRedisUrl.href,
      QUEUE_REDIS_URL: redisUrl,
      QUEUE_PREFIX: queuePrefix,
      WORKER_CONSUMERS_ENABLED: 'false',
      PAYMENTS_PROVIDER: 'simulated',
      PAYMENTS_SIMULATED_SCOPE: 'sim_chaos',
      PAYMENTS_SIMULATED_URL: simUrl,
      BETTER_AUTH_SECRET: 'chaos-test-secret-key-at-least-32-characters-long',
      BETTER_AUTH_URL: apiUrl,
      BETTER_AUTH_SESSION_COOKIE_NAME: 'orderflow_chaos_session',
      BETTER_AUTH_RATE_LIMIT_ENABLED: 'true',
      THROTTLE_TTL_MS: '60000',
      THROTTLE_LIMIT: '100',
      TRUSTED_ORIGINS: `${TRUSTED_ORIGIN},${apiUrl}`,
      MAIL_TRANSPORT: 'local',
      MAIL_DIRECTORY: mailDir,
    });

    try {
      await waitForApiLive(apiProc, apiUrl);
      const healthyReady = await fetch(`${apiUrl}/api/health/ready`);
      expect(healthyReady.status).toBe(200);

      // Suspend ONLY application Redis (queue Redis remains untouched).
      await appRedisProxy.suspend();

      const liveRes = await fetch(`${apiUrl}/api/health/live`);
      expect(liveRes.status).toBe(200);

      const t0 = Date.now();
      const readyOutage = await fetch(`${apiUrl}/api/health/ready`);
      expect(readyOutage.status).toBe(503);
      expect(Date.now() - t0).toBeLessThan(3_000);

      // Rate-limited public route and Better Auth rate-limited sign-in must fail closed (never 200).
      const throttledOutage = await fetch(`${apiUrl}/api/v1/products?limit=1`);
      expect(throttledOutage.status).toBeGreaterThanOrEqual(500);

      const authOutage = await fetch(`${apiUrl}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Origin: TRUSTED_ORIGIN,
        },
        body: JSON.stringify({
          email: 'nobody@chaos.test',
          password: 'Password123!',
        }),
      });
      expect(authOutage.status).toBeGreaterThanOrEqual(500);

      // Resume application Redis and verify recovery.
      await appRedisProxy.resume();
      await waitUntil(
        async () => {
          const res = await fetch(`${apiUrl}/api/health/ready`);
          return res.status === 200;
        },
        10_000,
        'API readiness recovery after app Redis restart',
      );

      const recoveredProducts = await fetch(
        `${apiUrl}/api/v1/products?limit=1`,
      );
      expect(recoveredProducts.status).toBe(200);
    } finally {
      await stopManagedChild(apiProc);
      await appRedisProxy.suspend();
    }
  }, 45_000);

  it('completes in-flight active jobs cleanly during compiled worker SIGTERM graceful shutdown', async () => {
    const { customerId, checkoutId } = await seedCatalogAndCustomer();
    const queuePrefix = `orderflow_wterm_${randomUUID().slice(0, 8)}`;

    let enteredProvider = false;
    let releaseProvider!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      releaseProvider = resolveGate;
    });
    simServer.setRequestHook(async (path) => {
      if (path === '/v1/payment-intents') {
        enteredProvider = true;
        await gate;
      }
    });

    const workerProc = spawnManagedNode('chaos-worker-sigterm', WORKER_DIST, {
      NODE_ENV: 'development',
      LOG_LEVEL: 'info',
      DATABASE_URL: process.env.DATABASE_URL!,
      REDIS_URL: redisUrl,
      QUEUE_PREFIX: queuePrefix,
      QUEUE_CONCURRENCY: '2',
      WORKER_CONSUMERS_ENABLED: 'true',
      WORKER_SHUTDOWN_TIMEOUT_MS: '10000',
      PAYMENTS_PROVIDER: 'simulated',
      PAYMENTS_SIMULATED_SCOPE: 'sim_chaos',
      PAYMENTS_SIMULATED_URL: simUrl,
      PAYMENTS_RECONCILIATION_ENABLED: 'true',
      PAYMENTS_RECONCILIATION_INTERVAL_MS: '150',
      BETTER_AUTH_SECRET: 'chaos-test-secret-key-at-least-32-characters-long',
      BETTER_AUTH_URL: 'http://localhost:4000',
      MAIL_TRANSPORT: 'local',
      MAIL_DIRECTORY: mailDir,
    });

    try {
      await waitForWorkerStarted(workerProc);

      const paymentId = randomUUID();
      const opId = randomUUID();
      await db.transaction(async (tx) => {
        await tx.insert(payments).values({
          id: paymentId,
          checkoutId,
          customerUserId: customerId,
          provider: 'simulated',
          providerScope: 'sim_chaos',
          providerPaymentId: null,
          expectedAmountMinor: 2_000,
          currency: 'USD',
          collectionStatus: 'provisioning',
          applicationStatus: 'pending',
        });
        await tx.insert(paymentGatewayOperations).values({
          id: opId,
          paymentId,
          operationType: 'create_intent',
          idempotencyKey: `orderflow:create_intent:${paymentId}`,
          requestFingerprint: `fp-${randomUUID()}`,
          status: 'pending',
          attemptCount: 0,
          nextAttemptAt: new Date(Date.now() - 1_000),
        });
      });

      await waitUntil(
        () => enteredProvider,
        10_000,
        'worker entering create_intent',
      );

      const callsBefore = simServer.store.createIntentCalls;
      // Send SIGTERM while the job is actively waiting on provider response.
      const stopPromise = stopManagedChild(workerProc, 'SIGTERM', 10_000);
      await new Promise((r) => setTimeout(r, 250));
      releaseProvider();

      const exit = await stopPromise;
      expect(exit?.clean).toBe(true);

      const [opAfter] = await db
        .select()
        .from(paymentGatewayOperations)
        .where(eq(paymentGatewayOperations.id, opId));
      expect(opAfter?.status).toBe('succeeded');
      expect(simServer.store.createIntentCalls - callsBefore).toBe(1);
    } finally {
      releaseProvider?.();
      await stopManagedChild(workerProc);
      const client = new Redis(redisUrl);
      try {
        const keys = await client.keys(`${queuePrefix}:*`);
        if (keys.length > 0) await client.del(...keys);
      } finally {
        await client.quit().catch(() => client.disconnect());
      }
    }
  }, 45_000);

  it('survives relay failure after enqueue, crash after DB commit before ack, stale worker CAS, and missing/retained Redis jobs', async () => {
    const queuePrefix = `orderflow_rel_${randomUUID().slice(0, 8)}`;
    process.env = {
      ...originalEnv,
      REDIS_URL: redisUrl,
      QUEUE_REDIS_URL: redisUrl,
      QUEUE_PREFIX: queuePrefix,
      WORKER_CONSUMERS_ENABLED: 'false',
      PAYMENTS_PROVIDER: 'simulated',
      PAYMENTS_SIMULATED_SCOPE: 'sim_chaos',
      PAYMENTS_SIMULATED_URL: simUrl,
      OUTBOX_LEASE_MS: '1000',
      OUTBOX_DISPATCHED_TIMEOUT_MS: '1000',
      OUTBOX_MAX_PROCESS_ATTEMPTS: '2',
    };

    const mod = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    await mod.init();

    const repo = mod.get(MessagingRepository);
    const relay = mod.get(OutboxRelayService);
    const producer = mod.get(QueueProducerService);
    const workerFactory = mod.get(QueueWorkerFactory);
    const paymentsSvc = mod.get(PaymentsService);
    const reconSvc = mod.get(PaymentReconciliationService);

    try {
      const { customerId, checkoutId } = await seedCatalogAndCustomer();
      await db
        .update(checkouts)
        .set({ status: 'cancelled', cancelledAt: new Date() })
        .where(eq(checkouts.id, checkoutId));

      // 1. Relay failure after queue enqueue before durable dispatch completion + stale CAS rejection.
      const evt1Id = randomUUID();
      const del1Id = randomUUID();
      await db.insert(outboxEvents).values({
        id: evt1Id,
        eventType: 'checkout.cancelled.v1',
        aggregateType: 'checkout',
        aggregateId: checkoutId,
        payload: {
          checkoutId,
          customerUserId: customerId,
          cancelledAt: new Date().toISOString(),
        },
      });
      await db.insert(outboxDeliveries).values({
        id: del1Id,
        eventId: evt1Id,
        consumer: 'payments.checkout_lifecycle',
        queueName: COMMERCE_EVENTS_QUEUE,
        state: 'dispatching',
        generation: 2,
        dispatchAttempts: 1,
        leaseOwner: 'crashed-relay',
        leaseUntil: new Date(Date.now() - 5_000),
      });

      // Simulate crashed relay having already enqueued g2 to BullMQ before crashing prior to DB commit.
      await producer.enqueue(
        COMMERCE_EVENTS_QUEUE,
        'checkout.cancelled.v1',
        {
          schemaVersion: 1,
          deliveryId: del1Id,
          eventId: evt1Id,
          eventType: 'checkout.cancelled.v1',
          aggregateId: checkoutId,
          generation: 2,
        },
        { jobId: buildDeterministicJobId('del', del1Id, 'g2'), attempts: 1 },
      );

      // Repair bumps generation to 3; stale relay attempting CAS at generation 2 must fail.
      const repaired = await relay.repairStuckDeliveries(10);
      expect(repaired).toBe(1);
      const staleCasOk = await repo.transactionWithRetry((tx) =>
        repo.markDeliveryDispatchedCas(
          tx,
          del1Id,
          2,
          new Date(Date.now() + 30_000),
          new Date(),
        ),
      );
      expect(staleCasOk).toBe(false);

      // 2. Crash after DB commit and before BullMQ job acknowledgement -> retry hits inbox deduplication.
      let attemptCount = 0;
      const w = workerFactory.createWorker(
        COMMERCE_EVENTS_QUEUE,
        async (payload) => {
          const outcome = await paymentsSvc.processCheckoutLifecycleDelivery(
            payload.deliveryId,
            payload.generation,
          );
          if (payload.generation === 3 && attemptCount === 0) {
            attemptCount += 1;
            throw new Error('CRASH_AFTER_DB_COMMIT_BEFORE_ACK');
          }
          expect(['processed', 'duplicate', 'stale']).toContain(outcome.status);
        },
      );
      await w.waitUntilReady();

      // Re-enqueue g3 with attempts: 2 to simulate BullMQ redelivery after post-commit crash.
      const delAfterRepair = await repo.readDeliveryById(repo.executor, del1Id);
      expect(delAfterRepair?.generation).toBe(3);
      await producer.enqueue(
        COMMERCE_EVENTS_QUEUE,
        'checkout.cancelled.v1',
        {
          schemaVersion: 1,
          deliveryId: del1Id,
          eventId: evt1Id,
          eventType: 'checkout.cancelled.v1',
          aggregateId: checkoutId,
          generation: 3,
        },
        { jobId: buildDeterministicJobId('del', del1Id, 'g3'), attempts: 2 },
      );

      await waitUntil(
        async () => {
          const row = await repo.readDeliveryById(repo.executor, del1Id);
          return row?.state === 'completed';
        },
        10_000,
        'delivery completed after post-commit crash retry',
      );

      const inboxRows = await db
        .select()
        .from(inboxMessages)
        .where(eq(inboxMessages.eventId, evt1Id));
      expect(inboxRows).toHaveLength(1);
      await w.close();

      // 3. Retained terminal BullMQ job while payment op is still pending in PG -> enqueueCoalesced replaces it.
      const paymentId = randomUUID();
      const opId = randomUUID();
      await db.transaction(async (tx) => {
        await tx.insert(payments).values({
          id: paymentId,
          checkoutId,
          customerUserId: customerId,
          provider: 'simulated',
          providerScope: 'sim_chaos',
          providerPaymentId: null,
          expectedAmountMinor: 2_000,
          currency: 'USD',
          collectionStatus: 'provisioning',
          applicationStatus: 'pending',
        });
        await tx.insert(paymentGatewayOperations).values({
          id: opId,
          paymentId,
          operationType: 'create_intent',
          idempotencyKey: `orderflow:create_intent:${paymentId}`,
          requestFingerprint: `fp-${randomUUID()}`,
          status: 'pending',
          attemptCount: 0,
          nextAttemptAt: new Date(Date.now() - 1_000),
        });
      });

      const retainedJobId = buildDeterministicJobId(
        'execute_gateway_operation',
        opId,
      );
      const tempPayWorker = workerFactory.createWorker(
        'payment-processing',
        async () => undefined,
      );
      await tempPayWorker.waitUntilReady();
      await producer.enqueue(
        'payment-processing',
        'execute_gateway_operation',
        {
          schemaVersion: 1,
          workKind: 'execute_gateway_operation',
          recordId: opId,
          generation: 1,
        },
        { jobId: retainedJobId, attempts: 1 },
      );
      await waitUntil(
        async () => {
          const job = await producer
            .getQueue('payment-processing')
            .getJob(retainedJobId);
          return (await job?.getState()) === 'completed';
        },
        10_000,
        'retained completed BullMQ job',
      );
      await tempPayWorker.close();

      // Now scheduleDuePaymentWork must remove the retained completed job and re-enqueue!
      const scheduled = await reconSvc.scheduleDuePaymentWork(10);
      expect(scheduled).toBeGreaterThanOrEqual(1);
    } finally {
      await mod.close();
      const client = new Redis(redisUrl);
      try {
        const keys = await client.keys(`${queuePrefix}:*`);
        if (keys.length > 0) await client.del(...keys);
      } finally {
        await client.quit().catch(() => client.disconnect());
      }
    }
  }, 45_000);

  it('bounds PostgreSQL pool exhaustion, recovers terminated connections, bounds SERIALIZABLE retries, and prevents duplicate mutations on post-provider DB failures', async () => {
    // 1. Bounded connection pool exhaustion + recovery.
    const smallPool = new Pool({
      connectionString: process.env.DATABASE_URL!,
      max: 2,
      connectionTimeoutMillis: 250,
    });
    const poolErrors: Error[] = [];
    smallPool.on('error', (err) => {
      poolErrors.push(err);
    });
    try {
      const c1 = await smallPool.connect();
      const c2 = await smallPool.connect();
      const t0 = Date.now();
      await expect(smallPool.connect()).rejects.toThrow();
      expect(Date.now() - t0).toBeLessThan(1_500);
      c1.release();
      c2.release();
      const c3 = await smallPool.connect();
      await c3.query('SELECT 1');
      c3.release();

      // 2. Lost pooled connection recovery via pg_terminate_backend.
      const killer = await smallPool.connect();
      const victim = await smallPool.connect();
      const { rows } = await victim.query<{ pid: number }>(
        'SELECT pg_backend_pid() AS pid',
      );
      const victimPid = rows[0]!.pid;
      victim.release();
      await killer.query('SELECT pg_terminate_backend($1)', [victimPid]);
      killer.release();
      await vi.waitFor(
        () => {
          expect(poolErrors.length).toBeGreaterThanOrEqual(1);
        },
        { timeout: 2_000 },
      );
      await expect(smallPool.query('SELECT 1 AS ok')).resolves.toMatchObject({
        rows: [{ ok: 1 }],
      });
    } finally {
      await smallPool.end();
    }

    // 3. Bounded SERIALIZABLE retry exhaustion.
    const { checkoutId } = await seedCatalogAndCustomer();
    let tx1Entered!: () => void;
    const tx1Ready = new Promise<void>((r) => {
      tx1Entered = r;
    });
    let releaseTx1!: () => void;
    const tx1Hold = new Promise<void>((r) => {
      releaseTx1 = r;
    });
    let tx2Entered!: () => void;
    const tx2Ready = new Promise<void>((r) => {
      tx2Entered = r;
    });
    let releaseTx2!: () => void;
    const tx2Hold = new Promise<void>((r) => {
      releaseTx2 = r;
    });

    const p1 = runTransactionWithRetry(
      db,
      async (tx) => {
        await tx.select().from(checkouts).where(eq(checkouts.id, checkoutId));
        tx1Entered();
        await tx1Hold;
        await tx
          .update(checkouts)
          .set({
            status: 'cancelled',
            cancelledAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(checkouts.id, checkoutId));
      },
      {
        scope: 'checkout',
        isolationLevel: 'serializable',
        exhaustedMessage: 'Concurrent change',
        maxAttempts: 2,
      },
    );

    await tx1Ready;
    const p2 = runTransactionWithRetry(
      db,
      async (tx) => {
        await tx.select().from(checkouts).where(eq(checkouts.id, checkoutId));
        tx2Entered();
        await tx2Hold;
        await tx
          .update(checkouts)
          .set({
            status: 'cancelled',
            cancelledAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(checkouts.id, checkoutId));
      },
      {
        scope: 'checkout',
        isolationLevel: 'serializable',
        exhaustedMessage: 'Concurrent change',
        maxAttempts: 1,
      },
    );

    await tx2Ready;
    releaseTx1();
    await p1;
    releaseTx2();
    const settled = await Promise.allSettled([p1, p2]);
    const fulfilled = settled.filter((s) => s.status === 'fulfilled');
    const rejected = settled.filter((s) => s.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      ConflictException,
    );

    // 4. DB failure after provider mutation does not cause duplicate provider object on idempotent replay.
    const queuePrefix = `orderflow_db_fail_${randomUUID().slice(0, 8)}`;
    process.env = {
      ...originalEnv,
      REDIS_URL: redisUrl,
      QUEUE_REDIS_URL: redisUrl,
      QUEUE_PREFIX: queuePrefix,
      WORKER_CONSUMERS_ENABLED: 'false',
      PAYMENTS_PROVIDER: 'simulated',
      PAYMENTS_SIMULATED_SCOPE: 'sim_chaos',
      PAYMENTS_SIMULATED_URL: simUrl,
    };
    const mod = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    await mod.init();
    try {
      const recon = mod.get(PaymentReconciliationService);
      const { customerId, checkoutId: chk2 } = await seedCatalogAndCustomer();
      const paymentId = randomUUID();
      const opId = randomUUID();
      const idempotencyKey = `orderflow:create_intent:${paymentId}`;

      // Pre-execute provider call directly (simulating provider succeeded before DB crashed before commit).
      const beforeIntents = simServer.store.intents.size;
      const obsRes = await fetch(`${simUrl}/v1/payment-intents`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'simulated',
          providerScope: 'sim_chaos',
          paymentId,
          checkoutId: chk2,
          customerUserId: customerId,
          amountMinor: 2_000,
          currency: 'USD',
          idempotencyKey,
        }),
      });
      expect(obsRes.status).toBe(200);
      expect(simServer.store.intents.size).toBe(beforeIntents + 1);

      await db.transaction(async (tx) => {
        await tx.insert(payments).values({
          id: paymentId,
          checkoutId: chk2,
          customerUserId: customerId,
          provider: 'simulated',
          providerScope: 'sim_chaos',
          providerPaymentId: null,
          expectedAmountMinor: 2_000,
          currency: 'USD',
          collectionStatus: 'provisioning',
          applicationStatus: 'pending',
        });
        await tx.insert(paymentGatewayOperations).values({
          id: opId,
          paymentId,
          operationType: 'create_intent',
          idempotencyKey,
          requestFingerprint: `fp-${randomUUID()}`,
          status: 'uncertain',
          attemptCount: 1,
          firstAttemptAt: new Date(),
          nextAttemptAt: new Date(Date.now() - 1_000),
        });
      });

      const ok = await recon.executeGatewayOperationById(opId);
      expect(ok).toBe(true);
      // Provider idempotency key prevented creating a second intent!
      expect(simServer.store.intents.size).toBe(beforeIntents + 1);
      const [payRow] = await db
        .select()
        .from(payments)
        .where(eq(payments.id, paymentId));
      expect(payRow?.providerPaymentId).toBeTruthy();
    } finally {
      await mod.close();
    }
  }, 45_000);

  it('isolates poison messages while healthy messages proceed, and preserves review_required & operation attempt state across DLQ replay', async () => {
    const queuePrefix = `orderflow_msg_${randomUUID().slice(0, 8)}`;
    process.env = {
      ...originalEnv,
      REDIS_URL: redisUrl,
      QUEUE_REDIS_URL: redisUrl,
      QUEUE_PREFIX: queuePrefix,
      WORKER_CONSUMERS_ENABLED: 'true',
      OUTBOX_RELAY_INTERVAL_MS: '100',
      OUTBOX_MAX_PROCESS_ATTEMPTS: '2',
      PAYMENTS_PROVIDER: 'simulated',
      PAYMENTS_SIMULATED_SCOPE: 'sim_chaos',
      PAYMENTS_SIMULATED_URL: simUrl,
      PAYMENTS_RECONCILIATION_ENABLED: 'false',
    };

    const mod = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    await mod.init();

    const dlq = mod.get(DeadLetterService);

    try {
      const { customerId, checkoutId: chkPoison } =
        await seedCatalogAndCustomer();
      const { checkoutId: chkHealthy } = await seedCatalogAndCustomer();
      await db
        .update(checkouts)
        .set({ status: 'cancelled', cancelledAt: new Date() })
        .where(eq(checkouts.id, chkHealthy));

      const poisonEvtId = randomUUID();
      const poisonDelId = randomUUID();
      const healthyEvtId = randomUUID();
      const healthyDelId = randomUUID();

      await db.insert(outboxEvents).values([
        {
          id: poisonEvtId,
          eventType: 'checkout.created.v1',
          aggregateType: 'checkout',
          aggregateId: chkPoison,
          payload: { invalid: 'poison' },
        },
        {
          id: healthyEvtId,
          eventType: 'checkout.cancelled.v1',
          aggregateType: 'checkout',
          aggregateId: chkHealthy,
          payload: {
            checkoutId: chkHealthy,
            customerUserId: customerId,
            cancelledAt: new Date().toISOString(),
          },
        },
      ]);

      await db.insert(outboxDeliveries).values([
        {
          id: poisonDelId,
          eventId: poisonEvtId,
          consumer: 'checkout.expiration',
          queueName: 'checkout-processing',
          state: 'pending',
          availableAt: new Date(Date.now() - 1_000),
          nextAttemptAt: new Date(Date.now() - 1_000),
        },
        {
          id: healthyDelId,
          eventId: healthyEvtId,
          consumer: 'payments.checkout_lifecycle',
          queueName: COMMERCE_EVENTS_QUEUE,
          state: 'pending',
          availableAt: new Date(Date.now() - 1_000),
          nextAttemptAt: new Date(Date.now() - 1_000),
        },
      ]);

      const readDelivery = async (id: string) => {
        const [row] = await db
          .select()
          .from(outboxDeliveries)
          .where(eq(outboxDeliveries.id, id));
        return row;
      };
      try {
        await waitUntil(
          async () => {
            const p = await readDelivery(poisonDelId);
            const h = await readDelivery(healthyDelId);
            return p?.state === 'dead_lettered' && h?.state === 'completed';
          },
          15_000,
          'poison dead-lettered while healthy delivery completes',
        );
      } catch (error) {
        // Keep the final delivery state, so a timeout says where each
        // delivery stopped (claim, dispatch, processing or retry backoff).
        const formatDelivery = (
          row: Awaited<ReturnType<typeof readDelivery>>,
        ) =>
          row
            ? JSON.stringify({
                state: row.state,
                generation: row.generation,
                dispatchAttempts: row.dispatchAttempts,
                processAttempts: row.processAttempts,
                lastErrorCode: row.lastErrorCode,
                nextAttemptAt: row.nextAttemptAt,
                leaseUntil: row.leaseUntil,
              })
            : 'missing';
        const [p, h] = await Promise.all([
          readDelivery(poisonDelId),
          readDelivery(healthyDelId),
        ]);
        throw new Error(
          `${(error as Error).message}\npoison: ${formatDelivery(p)}\nhealthy: ${formatDelivery(h)}`,
          { cause: error },
        );
      }

      // Dead-lettered delivery for a payment already in review_required with exhausted op must NOT reset review or attemptCount.
      const { customerId: revCustomerId, checkoutId: chkReview } =
        await seedCatalogAndCustomer();
      await db
        .update(checkouts)
        .set({ status: 'cancelled', cancelledAt: new Date() })
        .where(eq(checkouts.id, chkReview));

      const revPaymentId = randomUUID();
      const revOpId = randomUUID();
      const firstAttemptAt = new Date(Date.now() - 48 * 3_600_000);
      await db.transaction(async (tx) => {
        await tx.insert(payments).values({
          id: revPaymentId,
          checkoutId: chkReview,
          customerUserId: revCustomerId,
          provider: 'simulated',
          providerScope: 'sim_chaos',
          providerPaymentId: null,
          expectedAmountMinor: 2_000,
          currency: 'USD',
          collectionStatus: 'provisioning',
          applicationStatus: 'pending',
          reviewRequired: true,
          reviewReasonCode: 'create_intent_replay_window_expired',
        });
        await tx.insert(paymentGatewayOperations).values({
          id: revOpId,
          paymentId: revPaymentId,
          operationType: 'create_intent',
          idempotencyKey: `orderflow:create_intent:${revPaymentId}`,
          requestFingerprint: `fp-${randomUUID()}`,
          status: 'review_required',
          attemptCount: 3,
          firstAttemptAt,
          lastErrorCode: 'create_intent_replay_window_expired',
        });
      });

      const revEvtId = randomUUID();
      const revDelId = randomUUID();
      await db.insert(outboxEvents).values({
        id: revEvtId,
        eventType: 'checkout.cancelled.v1',
        aggregateType: 'checkout',
        aggregateId: chkReview,
        payload: {
          checkoutId: chkReview,
          customerUserId: revCustomerId,
          cancelledAt: new Date().toISOString(),
        },
      });
      await db.insert(outboxDeliveries).values({
        id: revDelId,
        eventId: revEvtId,
        consumer: 'payments.checkout_lifecycle',
        queueName: COMMERCE_EVENTS_QUEUE,
        state: 'dead_lettered',
        processAttempts: 2,
        deadLetteredAt: new Date(),
        lastErrorCode: 'TRANSIENT_FAILURE',
      });

      const replayed = await dlq.replayDeadLetterById({
        deliveryId: revDelId,
        actor: 'chaos-operator',
        reason: 'Verify replay boundary preservation',
      });
      expect(replayed.delivery.eventId).toBe(revEvtId);
      expect(replayed.delivery.consumer).toBe('payments.checkout_lifecycle');

      await waitUntil(
        async () => {
          const [row] = await db
            .select()
            .from(outboxDeliveries)
            .where(eq(outboxDeliveries.id, revDelId));
          return row?.state === 'completed';
        },
        15_000,
        'replayed delivery completed',
      );

      const [revPayAfter] = await db
        .select()
        .from(payments)
        .where(eq(payments.id, revPaymentId));
      const [revOpAfter] = await db
        .select()
        .from(paymentGatewayOperations)
        .where(eq(paymentGatewayOperations.id, revOpId));
      expect(revPayAfter?.reviewRequired).toBe(true);
      expect(revPayAfter?.reviewReasonCode).toBe(
        'create_intent_replay_window_expired',
      );
      expect(revOpAfter?.status).toBe('review_required');
      expect(revOpAfter?.attemptCount).toBe(3);
      expect(revOpAfter?.firstAttemptAt?.toISOString()).toBe(
        firstAttemptAt.toISOString(),
      );
    } finally {
      await mod.close();
      const client = new Redis(redisUrl);
      try {
        const keys = await client.keys(`${queuePrefix}:*`);
        if (keys.length > 0) await client.del(...keys);
      } finally {
        await client.quit().catch(() => client.disconnect());
      }
    }
  }, 45_000);
});
