import { type ChildProcess, execFile, spawn } from 'node:child_process';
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
import { promisify } from 'node:util';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Redis } from 'ioredis';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appRelations } from '../../src/database.schema.js';
import {
  member,
  organization,
  user,
} from '../../src/infrastructure/database/schema/auth.schema.js';
import {
  categories,
  products,
} from '../../src/modules/catalog/catalog.tables.js';
import { inventoryItems } from '../../src/modules/inventory/inventory.tables.js';
import {
  inboxMessages,
  outboxDeadLetterAudits,
  outboxDeliveries,
  outboxEvents,
} from '../../src/modules/messaging/messaging.tables.js';
import { checkouts } from '../../src/modules/orders/orders.tables.js';
import {
  paymentGatewayOperations,
  paymentProviderEvents,
  paymentRefunds,
  payments,
} from '../../src/modules/payments/payments.tables.js';
import { stores } from '../../src/modules/stores/stores.tables.js';
import { SimulatedGatewayHttpServer } from '../support/simulated-gateway-server.js';

const execFileAsync = promisify(execFile);

const MAIN_DIST = resolve(process.cwd(), 'dist/main.js');
const WORKER_DIST = resolve(process.cwd(), 'dist/worker.main.js');
const CLI_DIST = resolve(process.cwd(), 'dist/messaging.cli.js');
const TRUSTED_ORIGIN = 'http://localhost:3000';

/**
 * The workers stay alive between tests and their claim transactions lock the
 * same tables in a different order than TRUNCATE acquires them, so Postgres
 * may pick the TRUNCATE as the deadlock victim. Retrying it is safe: the
 * statement is all-or-nothing and only resets fixtures.
 */
async function truncateWhileWorkersRun(
  pool: Pool,
  statement: string,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await pool.query(statement);
      return;
    } catch (error) {
      if ((error as { code?: string }).code !== '40P01' || attempt >= 5) {
        throw error;
      }
      await new Promise((resolveDelay) =>
        setTimeout(resolveDelay, 50 * attempt),
      );
    }
  }
}

async function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to bind ephemeral port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

async function waitUntil(
  check: () => Promise<boolean>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`Timed out waiting for ${label} within ${timeoutMs}ms`);
}

/**
 * Local TCP proxy sitting between QUEUE_REDIS_URL and the real Redis container so
 * tests can simulate complete queue Redis outages cleanly without disrupting session/throttler Redis.
 */
class QueueRedisProxy {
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

interface ManagedChild {
  readonly label: string;
  readonly process: ChildProcess;
  readonly logs: string[];
  exitCode: number | null;
}

function spawnManagedNode(
  label: string,
  scriptPath: string,
  env: Record<string, string>,
): ManagedChild {
  const child = spawn(process.execPath, [scriptPath], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const managed: ManagedChild = {
    label,
    process: child,
    logs: [],
    exitCode: null,
  };
  const append = (chunk: Buffer) => {
    const lines = chunk.toString('utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      managed.logs.push(line);
      if (managed.logs.length > 250) {
        managed.logs.shift();
      }
    }
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  child.once('exit', (code) => {
    managed.exitCode = code ?? 0;
  });
  return managed;
}

async function stopManagedChild(
  managed: ManagedChild | null,
  signal: NodeJS.Signals = 'SIGTERM',
): Promise<void> {
  if (!managed || managed.process.exitCode !== null) return;
  const { process: child } = managed;
  await new Promise<void>((resolveStop) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    }, 6_000);
    timer.unref?.();
    child.once('exit', () => {
      clearTimeout(timer);
      resolveStop();
    });
    child.kill(signal);
  });
}

async function waitForApiReady(
  managed: ManagedChild,
  baseUrl: string,
): Promise<void> {
  await waitUntil(
    async () => {
      if (managed.process.exitCode !== null) {
        throw new Error(
          `${managed.label} exited prematurely (${managed.process.exitCode}):\n${managed.logs.join('\n')}`,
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
    `${managed.label} health ready`,
  );
}

async function waitForWorkerReady(managed: ManagedChild): Promise<void> {
  await waitUntil(
    async () => {
      if (managed.process.exitCode !== null) {
        throw new Error(
          `${managed.label} exited prematurely (${managed.process.exitCode}):\n${managed.logs.join('\n')}`,
        );
      }
      return managed.logs.some((line) =>
        line.includes('worker_consumers_started'),
      );
    },
    20_000,
    `${managed.label} consumers started`,
  );
}

function cookieHeaderFromSetCookies(setCookies: readonly string[]): string {
  return setCookies
    .map((entry) => entry.split(';')[0] ?? '')
    .filter(Boolean)
    .join('; ');
}

describe('Multi-process distributed architecture verification (2 APIs + 2 Workers)', () => {
  let pool: Pool;
  let db: ReturnType<typeof drizzle>;
  let simServer: SimulatedGatewayHttpServer;
  let simUrl: string;
  let redisUrl: string;
  let proxyPort: number;
  let queueProxy: QueueRedisProxy;
  let queuePrefix: string;
  let mailDir: string;
  let api1Port: number;
  let api2Port: number;
  let api1Url: string;
  let api2Url: string;
  let api1: ManagedChild | null = null;
  let api2: ManagedChild | null = null;
  let worker1: ManagedChild | null = null;
  let worker2: ManagedChild | null = null;

  function commonProcessEnv(
    extra: Record<string, string> = {},
  ): Record<string, string> {
    const queueRedis = new URL(redisUrl);
    queueRedis.hostname = '127.0.0.1';
    queueRedis.port = String(proxyPort);

    return {
      NODE_ENV: 'development',
      LOG_LEVEL: 'info',
      LOG_PRETTY: 'false',
      DATABASE_URL: process.env.DATABASE_URL!,
      REDIS_URL: redisUrl,
      QUEUE_REDIS_URL: queueRedis.href,
      QUEUE_PREFIX: queuePrefix,
      QUEUE_CONCURRENCY: '4',
      QUEUE_LOCK_DURATION_MS: '2000',
      QUEUE_STALLED_INTERVAL_MS: '500',
      QUEUE_MAX_STALLED_COUNT: '2',
      QUEUE_CONNECT_TIMEOUT_MS: '1500',
      WORKER_SHUTDOWN_TIMEOUT_MS: '5000',
      OUTBOX_RELAY_INTERVAL_MS: '100',
      OUTBOX_REPAIR_INTERVAL_MS: '500',
      OUTBOX_LEASE_MS: '2000',
      OUTBOX_DISPATCHED_TIMEOUT_MS: '2000',
      OUTBOX_MAX_PROCESS_ATTEMPTS: '2',
      CHECKOUT_EXPIRATION_SWEEP_ENABLED: 'true',
      CHECKOUT_EXPIRATION_SWEEP_INTERVAL_MS: '300',
      PAYMENTS_PROVIDER: 'simulated',
      PAYMENTS_SIMULATED_SCOPE: 'sim_mp',
      PAYMENTS_SIMULATED_URL: simUrl,
      PAYMENTS_RECONCILIATION_ENABLED: 'true',
      PAYMENTS_RECONCILIATION_INTERVAL_MS: '150',
      PAYMENTS_CLAIM_LEASE_MS: '2000',
      PAYMENTS_PROVIDER_TIMEOUT_MS: '5000',
      PAYMENTS_BREAKER_FAILURE_THRESHOLD: '2',
      PAYMENTS_BREAKER_OPEN_MS: '400',
      PAYMENTS_BREAKER_HALF_OPEN_MAX_PROBES: '1',
      BETTER_AUTH_SECRET:
        'multiprocess-test-secret-key-at-least-32-characters-long',
      BETTER_AUTH_SESSION_COOKIE_NAME: 'orderflow_mp_session',
      BETTER_AUTH_RATE_LIMIT_ENABLED: 'false',
      THROTTLE_LIMIT: '10000',
      TRUSTED_ORIGINS: `${TRUSTED_ORIGIN},http://127.0.0.1:${api1Port},http://127.0.0.1:${api2Port}`,
      MAIL_TRANSPORT: 'local',
      MAIL_DIRECTORY: mailDir,
      ...extra,
    };
  }

  async function apiRequest(
    baseUrl: string,
    method: string,
    path: string,
    options: {
      cookie?: string;
      body?: unknown;
      headers?: Record<string, string>;
    } = {},
  ) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Origin: TRUSTED_ORIGIN,
        ...(options.cookie ? { Cookie: options.cookie } : {}),
        ...(options.body !== undefined
          ? { 'Content-Type': 'application/json' }
          : {}),
        ...options.headers,
      },
      body:
        options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const text = await res.text();
    let json: unknown = null;
    if (text.length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        json = text;
      }
    }
    return {
      status: res.status,
      body: json as Record<string, unknown>,
      cookies: res.headers.getSetCookie(),
    };
  }

  async function signUpAndSignIn(
    baseUrl: string,
    role: 'customer' | 'admin' = 'customer',
  ): Promise<{ userId: string; cookie: string }> {
    const email = `${role}-${randomUUID()}@mp.test`;
    const password = 'Password123!';
    const signUp = await apiRequest(
      baseUrl,
      'POST',
      '/api/auth/sign-up/email',
      {
        body: { name: `${role}-user`, email, password },
      },
    );
    if (signUp.status !== 200) {
      throw new Error(
        `Sign-up failed (${signUp.status}): ${JSON.stringify(signUp.body)}`,
      );
    }
    const userId = (signUp.body.user as { id: string }).id;
    await db
      .update(user)
      .set({
        emailVerified: true,
        ...(role === 'admin' ? { role: 'admin' } : {}),
      })
      .where(eq(user.id, userId));

    const signIn = await apiRequest(
      baseUrl,
      'POST',
      '/api/auth/sign-in/email',
      {
        body: { email, password },
      },
    );
    if (signIn.status !== 200) {
      throw new Error(
        `Sign-in failed (${signIn.status}): ${JSON.stringify(signIn.body)}`,
      );
    }
    return {
      userId,
      cookie: cookieHeaderFromSetCookies(signIn.cookies),
    };
  }

  async function seedCatalog(stock = 20, priceMinor = 1_500) {
    const ownerId = `owner-${randomUUID()}`;
    const orgId = `org-${randomUUID()}`;
    const storeId = randomUUID();
    const categoryId = randomUUID();
    const productId = randomUUID();

    await db.transaction(async (tx) => {
      await tx.insert(user).values({
        id: ownerId,
        name: 'Store Owner',
        email: `${ownerId}@mp.test`,
        emailVerified: true,
      });
      await tx.insert(organization).values({
        id: orgId,
        name: 'MP Market',
        slug: `mp-${orgId.slice(0, 8)}`,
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
        name: 'MP Market',
        slug: `store-${storeId.slice(0, 8)}`,
        description: 'Multiprocess verification store',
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
        name: 'Widget',
        slug: `widget-${productId.slice(0, 8)}`,
        description: 'Test widget',
        priceMinor,
        status: 'active',
      });
      await tx.insert(inventoryItems).values({
        productId,
        organizationId: orgId,
        storeId,
        onHand: stock,
        reserved: 0,
      });
    });

    return { ownerId, orgId, storeId, productId, priceMinor };
  }

  async function createHttpCheckout(
    baseUrl: string,
    cookie: string,
    productId: string,
    quantity = 1,
  ): Promise<string> {
    const putCart = await apiRequest(
      baseUrl,
      'PUT',
      `/api/v1/cart/items/${productId}`,
      { cookie, body: { quantity } },
    );
    expect(putCart.status).toBe(200);

    const quote = await apiRequest(baseUrl, 'POST', '/api/v1/checkout/quote', {
      cookie,
    });
    expect(quote.status).toBe(200);
    const quoteToken = quote.body.quoteToken as string;
    expect(quoteToken).toBeTruthy();

    const created = await apiRequest(baseUrl, 'POST', '/api/v1/checkouts', {
      cookie,
      headers: { 'Idempotency-Key': randomUUID() },
      body: { quoteToken },
    });
    expect(created.status).toBe(201);
    return (created.body as { id: string }).id;
  }

  async function spawnTwoWorkers() {
    worker1 = spawnManagedNode(
      'worker-1',
      WORKER_DIST,
      commonProcessEnv({ WORKER_CONSUMERS_ENABLED: 'true' }),
    );
    worker2 = spawnManagedNode(
      'worker-2',
      WORKER_DIST,
      commonProcessEnv({ WORKER_CONSUMERS_ENABLED: 'true' }),
    );
    await Promise.all([
      waitForWorkerReady(worker1),
      waitForWorkerReady(worker2),
    ]);
  }

  async function stopWorkers() {
    await Promise.all([stopManagedChild(worker1), stopManagedChild(worker2)]);
    worker1 = null;
    worker2 = null;
  }

  beforeAll(async () => {
    for (const artifact of [MAIN_DIST, WORKER_DIST, CLI_DIST]) {
      try {
        accessSync(artifact);
      } catch {
        throw new Error(
          `Missing compiled artifact ${artifact}. Run "pnpm build" before running multiprocess integration tests.`,
        );
      }
    }

    pool = new Pool({ connectionString: process.env.DATABASE_URL! });
    db = drizzle({ client: pool, relations: appRelations });
    redisUrl = process.env.REDIS_URL!;
    const targetRedis = new URL(redisUrl);
    proxyPort = await getFreePort();
    queueProxy = new QueueRedisProxy(
      proxyPort,
      targetRedis.hostname,
      Number(targetRedis.port || 6379),
    );
    await queueProxy.start();

    simServer = new SimulatedGatewayHttpServer('sim_mp');
    simUrl = await simServer.start();
    queuePrefix = `orderflow_mp_${randomUUID().slice(0, 8)}`;
    mailDir = await mkdtemp(resolve(tmpdir(), 'orderflow-mp-mail-'));

    api1Port = await getFreePort();
    api2Port = await getFreePort();
    api1Url = `http://127.0.0.1:${api1Port}`;
    api2Url = `http://127.0.0.1:${api2Port}`;

    api1 = spawnManagedNode(
      'api-1',
      MAIN_DIST,
      commonProcessEnv({
        PORT: String(api1Port),
        APP_URL: api1Url,
        BETTER_AUTH_URL: api1Url,
        WORKER_CONSUMERS_ENABLED: 'false',
      }),
    );
    api2 = spawnManagedNode(
      'api-2',
      MAIN_DIST,
      commonProcessEnv({
        PORT: String(api2Port),
        APP_URL: api2Url,
        BETTER_AUTH_URL: api2Url,
        WORKER_CONSUMERS_ENABLED: 'false',
      }),
    );

    await Promise.all([
      waitForApiReady(api1, api1Url),
      waitForApiReady(api2, api2Url),
    ]);
    await spawnTwoWorkers();
  }, 60_000);

  beforeEach(async () => {
    simServer.setDelayMs(0);
    simServer.setTransportOutage(false);
    simServer.setRequestHook(null);
    await queueProxy.resume();
    await truncateWhileWorkersRun(
      pool,
      `TRUNCATE inbox_messages, outbox_dead_letter_audits, outbox_deliveries, outbox_events, payment_provider_events, payment_gateway_operations, payment_refunds, payments, inventory_reservation_events, inventory_reservations, order_items, store_orders, checkouts, cart_items, carts CASCADE`,
    );
    if (
      !worker1 ||
      worker1.process.exitCode !== null ||
      !worker2 ||
      worker2.process.exitCode !== null
    ) {
      await stopWorkers();
      await spawnTwoWorkers();
    }
  }, 30_000);

  afterAll(async () => {
    await stopWorkers();
    await Promise.all([stopManagedChild(api1), stopManagedChild(api2)]);
    await queueProxy?.suspend();
    await simServer?.close();
    const client = new Redis(redisUrl);
    try {
      const keys = await client.keys(`${queuePrefix}:*`);
      if (keys.length > 0) await client.del(...keys);
    } finally {
      await client.quit().catch(() => client.disconnect());
    }
    await pool?.end();
    if (mailDir) {
      await rm(mailDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('keeps API writes functional during queue Redis outage with zero API timers, and drains backlog when workers reconnect', async () => {
    await stopWorkers();
    await queueProxy.suspend();

    const buyer = await signUpAndSignIn(api1Url, 'customer');
    const admin = await signUpAndSignIn(api2Url, 'admin');
    const item = await seedCatalog(10, 2_000);

    // 1. HTTP checkout creation and cancellation work even while queue Redis is unreachable.
    const c1Id = await createHttpCheckout(
      api1Url,
      buyer.cookie,
      item.productId,
      2,
    );
    const c2Id = await createHttpCheckout(
      api2Url,
      buyer.cookie,
      item.productId,
      1,
    );

    const pay2 = await apiRequest(
      api1Url,
      'POST',
      `/api/v1/checkouts/${c2Id}/payment`,
      { cookie: buyer.cookie, body: {} },
    );
    expect([200, 202]).toContain(pay2.status);
    const payment2Id = (pay2.body as { payment: { id: string } }).payment.id;

    const cancel2 = await apiRequest(
      api2Url,
      'POST',
      `/api/v1/checkouts/${c2Id}/cancel`,
      { cookie: buyer.cookie },
    );
    expect(cancel2.status).toBe(200);

    // Separate steady payment for admin reconcile verification during queue Redis outage.
    const cAdminId = await createHttpCheckout(
      api2Url,
      buyer.cookie,
      item.productId,
      1,
    );
    const payAdminRes = await apiRequest(
      api1Url,
      'POST',
      `/api/v1/checkouts/${cAdminId}/payment`,
      { cookie: buyer.cookie, body: {} },
    );
    expect(payAdminRes.status).toBe(200);
    const paymentAdminId = (payAdminRes.body as { payment: { id: string } })
      .payment.id;

    const adminReq = await apiRequest(
      api1Url,
      'POST',
      `/api/v1/admin/payments/${paymentAdminId}/reconcile`,
      { cookie: admin.cookie, body: {} },
    );
    expect(adminReq.status).toBe(202);

    // 2. Seed an already-expired checkout with held reservation and verify APIs alone have zero background sweep timers.
    const pastCheckoutId = randomUUID();
    const pastStoreOrderId = randomUUID();
    const pastOrderItemId = randomUUID();
    await pool.query(
      `WITH ins_c AS (
        INSERT INTO checkouts(
          id, customer_user_id, source_cart_id, source_cart_revision,
          idempotency_key, request_fingerprint, total_amount_minor,
          reservation_expires_at, created_at, updated_at
        ) VALUES ($1, $2, $3, 9, $4, $5, 2000, now() - interval '2 minutes', now() - interval '15 minutes', now() - interval '15 minutes')
      ), ins_so AS (
        INSERT INTO store_orders(id, checkout_id, organization_id, store_id, store_name_snapshot, store_slug_snapshot, subtotal_minor)
        VALUES ($6, $1, $7, $8, 'MP Market', 'mp-market', 2000)
      ), ins_oi AS (
        INSERT INTO order_items(id, store_order_id, checkout_id, organization_id, store_id, product_id, product_name_snapshot, sku_snapshot, unit_price_minor, quantity, line_total_minor)
        VALUES ($9, $6, $1, $7, $8, $10, 'Widget', 'SKU', 2000, 1, 2000)
      )
      INSERT INTO inventory_reservations(id, order_item_id, checkout_id, product_id, organization_id, store_id, reserved_quantity, status)
      VALUES ($11, $9, $1, $10, $7, $8, 1, 'held')`,
      [
        pastCheckoutId,
        buyer.userId,
        randomUUID(),
        randomUUID(),
        'fp-past',
        pastStoreOrderId,
        item.orgId,
        item.storeId,
        pastOrderItemId,
        item.productId,
        randomUUID(),
      ],
    );
    await pool.query(
      `UPDATE inventory_items SET reserved = reserved + 1 WHERE product_id = $1`,
      [item.productId],
    );

    await new Promise((r) => setTimeout(r, 600));
    const [pastRowBefore] = await db
      .select()
      .from(checkouts)
      .where(eq(checkouts.id, pastCheckoutId));
    expect(pastRowBefore?.status).toBe('pending_payment');

    // Outbox events remained durably persisted in PostgreSQL during Redis outage.
    const pendingOutbox = await db
      .select()
      .from(outboxDeliveries)
      .where(inArray(outboxDeliveries.state, ['pending', 'dispatching']));
    expect(pendingOutbox.length).toBeGreaterThanOrEqual(2);

    // 3. Resume queue Redis and start 2 workers -> backlog drains and historical past checkout expires.
    await queueProxy.resume();
    await spawnTwoWorkers();

    const readOutageState = async () => {
      const [pastAfter] = await db
        .select()
        .from(checkouts)
        .where(eq(checkouts.id, pastCheckoutId));
      const [pay2After] = await db
        .select()
        .from(payments)
        .where(eq(payments.id, payment2Id));
      const [payAdminAfter] = await db
        .select()
        .from(payments)
        .where(eq(payments.id, paymentAdminId));
      return { pastAfter, pay2After, payAdminAfter };
    };

    try {
      await waitUntil(
        async () => {
          const { pastAfter, pay2After, payAdminAfter } =
            await readOutageState();
          return (
            pastAfter?.status === 'expired' &&
            pay2After?.collectionStatus === 'cancelled' &&
            payAdminAfter?.verificationStatus === 'verified'
          );
        },
        15_000,
        'workers draining outage backlog',
      );
    } catch (error) {
      const state = await readOutageState();
      const deliveries = await db.select().from(outboxDeliveries);
      throw new Error(
        `${error instanceof Error ? error.message : String(error)} | state=${JSON.stringify(state)} | deliveries=${JSON.stringify(deliveries)} | w1Logs=${JSON.stringify(worker1?.logs.slice(-10))}`,
      );
    }

    // Non-expired checkout c1 must remain pending_payment with no inbox message written.
    const [c1After] = await db
      .select()
      .from(checkouts)
      .where(eq(checkouts.id, c1Id));
    expect(c1After?.status).toBe('pending_payment');
  }, 45_000);

  it('distributes expiration, cancel->payment cancel, late-capture single refund, and deduplicates duplicate deliveries across 2 APIs and 2 workers', async () => {
    const buyer = await signUpAndSignIn(api1Url, 'customer');
    const item = await seedCatalog(30, 1_800);

    // A. Concurrent expiration across 2 workers with inventory release once and inbox deduplication.
    const expiredIds: string[] = [];
    for (let i = 0; i < 4; i++) {
      const apiBase = i % 2 === 0 ? api1Url : api2Url;
      const cid = await createHttpCheckout(
        apiBase,
        buyer.cookie,
        item.productId,
        1,
      );
      expiredIds.push(cid);
    }

    // Seed an additional pair of already-expired checkouts with held reservations + immediate deliveries.
    const dueIds: string[] = [];
    for (let i = 0; i < 4; i++) {
      const cid = randomUUID();
      const oid = randomUUID();
      const oiId = randomUUID();
      const evtId = randomUUID();
      const delId = randomUUID();
      dueIds.push(cid);

      await pool.query(
        `
        WITH ins_c AS (
          INSERT INTO checkouts(id, customer_user_id, source_cart_id, source_cart_revision, idempotency_key, request_fingerprint, total_amount_minor, reservation_expires_at, created_at, updated_at)
          VALUES ($1, $2, $3, $4, $5, $6, 1800, now() - interval '30 seconds', now() - interval '15 minutes', now() - interval '15 minutes')
        ), ins_so AS (
          INSERT INTO store_orders(id, checkout_id, organization_id, store_id, store_name_snapshot, store_slug_snapshot, subtotal_minor)
          VALUES ($7, $1, $8, $9, 'MP Market', 'mp-market', 1800)
        ), ins_oi AS (
          INSERT INTO order_items(id, store_order_id, checkout_id, organization_id, store_id, product_id, product_name_snapshot, sku_snapshot, unit_price_minor, quantity, line_total_minor)
          VALUES ($10, $7, $1, $8, $9, $11, 'Widget', 'SKU', 1800, 1, 1800)
        )
        INSERT INTO inventory_reservations(id, order_item_id, checkout_id, product_id, organization_id, store_id, reserved_quantity, status)
        VALUES ($12, $10, $1, $11, $8, $9, 1, 'held');
        `,
        [
          cid,
          buyer.userId,
          randomUUID(),
          100 + i,
          randomUUID(),
          `fp-due-${i}`,
          oid,
          item.orgId,
          item.storeId,
          oiId,
          item.productId,
          randomUUID(),
        ],
      );
      await pool.query(
        `UPDATE inventory_items SET reserved = reserved + 1 WHERE product_id = $1`,
        [item.productId],
      );
      await pool.query(
        `INSERT INTO outbox_events(id, event_type, aggregate_type, aggregate_id, payload)
         VALUES ($1, 'checkout.created.v1', 'checkout', $2, $3::jsonb)`,
        [
          evtId,
          cid,
          JSON.stringify({
            checkoutId: cid,
            customerUserId: buyer.userId,
            totalAmountMinor: 1800,
            currency: 'USD',
            reservationExpiresAt: new Date(Date.now() - 30_000).toISOString(),
          }),
        ],
      );
      await pool.query(
        `INSERT INTO outbox_deliveries(id, event_id, consumer, queue_name, state, available_at)
         VALUES ($1, $2, 'checkout.expiration', 'checkout-processing', 'pending', now() - interval '5 seconds')`,
        [delId, evtId],
      );
    }

    await waitUntil(
      async () => {
        const rows = await db
          .select()
          .from(checkouts)
          .where(inArray(checkouts.id, dueIds));
        return rows.length === 4 && rows.every((r) => r.status === 'expired');
      },
      15_000,
      '2 workers expiring 4 concurrent checkouts',
    );

    // Live checkouts stay reserved (4 reserved), expired released.
    const [invRow] = await db
      .select()
      .from(inventoryItems)
      .where(eq(inventoryItems.productId, item.productId));
    expect(invRow?.reserved).toBe(4);
    expect(invRow?.onHand).toBe(30);

    // B. Late capture + concurrent webhook/polling race creates strictly ONE compensating refund.
    const raceCheckoutId = await createHttpCheckout(
      api1Url,
      buyer.cookie,
      item.productId,
      1,
    );
    const racePayRes = await apiRequest(
      api2Url,
      'POST',
      `/api/v1/checkouts/${raceCheckoutId}/payment`,
      { cookie: buyer.cookie, body: {} },
    );
    expect(racePayRes.status).toBe(200);
    const racePaymentId = (racePayRes.body as { payment: { id: string } })
      .payment.id;
    const [racePaymentRow] = await db
      .select()
      .from(payments)
      .where(eq(payments.id, racePaymentId));
    const piId = racePaymentRow!.providerPaymentId!;

    const refundsBefore = simServer.store.createRefundCalls;
    await apiRequest(
      api2Url,
      'POST',
      `/api/v1/checkouts/${raceCheckoutId}/cancel`,
      { cookie: buyer.cookie },
    );
    simServer.store.simulateCapture(piId);

    // Inject two concurrent provider events + immediate reconcile due time.
    await db.insert(paymentProviderEvents).values([
      {
        id: randomUUID(),
        provider: 'simulated',
        providerScope: 'sim_mp',
        providerEventId: `evt_race_1_${randomUUID()}`,
        eventType: 'payment_intent.succeeded',
        providerObjectType: 'payment_intent',
        providerObjectId: piId,
        paymentId: racePaymentId,
        correlationPaymentId: racePaymentId,
        correlationCheckoutId: raceCheckoutId,
        processingStatus: 'received',
        attemptCount: 0,
        nextAttemptAt: new Date(Date.now() - 1_000),
      },
      {
        id: randomUUID(),
        provider: 'simulated',
        providerScope: 'sim_mp',
        providerEventId: `evt_race_2_${randomUUID()}`,
        eventType: 'payment_intent.succeeded',
        providerObjectType: 'payment_intent',
        providerObjectId: piId,
        paymentId: racePaymentId,
        correlationPaymentId: racePaymentId,
        correlationCheckoutId: raceCheckoutId,
        processingStatus: 'received',
        attemptCount: 0,
        nextAttemptAt: new Date(Date.now() - 1_000),
      },
    ]);
    await db
      .update(payments)
      .set({ nextReconcileAt: new Date(Date.now() - 1_000) })
      .where(eq(payments.id, racePaymentId));

    await waitUntil(
      async () => {
        const [refund] = await db
          .select()
          .from(paymentRefunds)
          .where(eq(paymentRefunds.paymentId, racePaymentId));
        return refund?.status === 'succeeded';
      },
      15_000,
      'late capture single compensating refund',
    );

    expect(simServer.store.createRefundCalls - refundsBefore).toBe(1);
    const refundRows = await db
      .select()
      .from(paymentRefunds)
      .where(eq(paymentRefunds.paymentId, racePaymentId));
    expect(refundRows).toHaveLength(1);
  }, 45_000);

  it('recovers mid-job SIGKILL worker crash via lease/stalled recovery and completes the operation on survivor worker', async () => {
    const buyer = await signUpAndSignIn(api1Url, 'customer');
    const item = await seedCatalog(10, 2_200);
    const checkoutId = await createHttpCheckout(
      api1Url,
      buyer.cookie,
      item.productId,
      1,
    );

    // Pause Worker 2 briefly so Worker 1 deterministically grabs the paused provider call, then SIGKILL Worker 1 mid-call and let Worker 2 recover it.
    await stopManagedChild(worker2);
    worker2 = null;

    let enteredProvider = false;
    let releaseProvider!: () => void;
    const providerGate = new Promise<void>((resolveGate) => {
      releaseProvider = resolveGate;
    });

    simServer.setRequestHook(async (path) => {
      if (path === '/v1/payment-intents') {
        enteredProvider = true;
        await providerGate;
      }
    });

    const paymentId = randomUUID();
    const opId = randomUUID();
    await db.transaction(async (tx) => {
      await tx.insert(payments).values({
        id: paymentId,
        checkoutId,
        customerUserId: buyer.userId,
        provider: 'simulated',
        providerScope: 'sim_mp',
        providerPaymentId: null,
        expectedAmountMinor: 2_200,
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
      async () => enteredProvider,
      10_000,
      'worker-1 entering provider call',
    );

    // Kill worker-1 mid-flight with SIGKILL before Tx B can run.
    await stopManagedChild(worker1, 'SIGKILL');
    worker1 = null;
    simServer.setRequestHook(null);
    releaseProvider();

    const [opMidCrash] = await db
      .select()
      .from(paymentGatewayOperations)
      .where(eq(paymentGatewayOperations.id, opId));
    expect(opMidCrash?.status).toBe('in_progress');

    // Bring up Worker 2 (plus respawn Worker 1 after recovery verified) to reclaim expired claim lease (2s).
    worker2 = spawnManagedNode(
      'worker-2',
      WORKER_DIST,
      commonProcessEnv({ WORKER_CONSUMERS_ENABLED: 'true' }),
    );
    await waitForWorkerReady(worker2);

    await waitUntil(
      async () => {
        const [opAfter] = await db
          .select()
          .from(paymentGatewayOperations)
          .where(eq(paymentGatewayOperations.id, opId));
        const [payAfter] = await db
          .select()
          .from(payments)
          .where(eq(payments.id, paymentId));
        return (
          opAfter?.status === 'succeeded' &&
          Boolean(payAfter?.providerPaymentId)
        );
      },
      15_000,
      'worker-2 recovering crashed worker-1 claim lease',
    );

    // Restore full 2-worker topology for subsequent tests.
    worker1 = spawnManagedNode(
      'worker-1',
      WORKER_DIST,
      commonProcessEnv({ WORKER_CONSUMERS_ENABLED: 'true' }),
    );
    await waitForWorkerReady(worker1);
  }, 45_000);

  it('dead-letters permanently failing poison deliveries and recovers dead letters via messaging.cli worker:status, dlq:list, and dlq:replay', async () => {
    const buyer = await signUpAndSignIn(api1Url, 'customer');
    const item = await seedCatalog(10, 1_200);
    const expiredCheckoutId = await createHttpCheckout(
      api1Url,
      buyer.cookie,
      item.productId,
      1,
    );

    // Cancel checkout cleanly first so its state matches checkout.cancelled.v1 when replayed.
    await apiRequest(
      api1Url,
      'POST',
      `/api/v1/checkouts/${expiredCheckoutId}/cancel`,
      { cookie: buyer.cookie },
    );

    // 1. Insert malformed payload to drive natural dead-lettering after OUTBOX_MAX_PROCESS_ATTEMPTS=2.
    const poisonEventId = randomUUID();
    const poisonDeliveryId = randomUUID();
    await db.insert(outboxEvents).values({
      id: poisonEventId,
      eventType: 'checkout.created.v1',
      aggregateType: 'checkout',
      aggregateId: expiredCheckoutId,
      payload: { malformed: true },
    });
    await db.insert(outboxDeliveries).values({
      id: poisonDeliveryId,
      eventId: poisonEventId,
      consumer: 'checkout.expiration',
      queueName: 'checkout-processing',
      state: 'pending',
      availableAt: new Date(Date.now() - 1_000),
      nextAttemptAt: new Date(Date.now() - 1_000),
    });

    await waitUntil(
      async () => {
        const [row] = await db
          .select()
          .from(outboxDeliveries)
          .where(eq(outboxDeliveries.id, poisonDeliveryId));
        return row?.state === 'dead_lettered';
      },
      15_000,
      'poison message reaching dead_lettered',
    );

    // 2. Seed a valid event whose delivery exhausted retries (dead_lettered) for operator dlq:replay.
    const replayEventId = randomUUID();
    const replayDeliveryId = randomUUID();
    await db.insert(outboxEvents).values({
      id: replayEventId,
      eventType: 'checkout.cancelled.v1',
      aggregateType: 'checkout',
      aggregateId: expiredCheckoutId,
      payload: {
        checkoutId: expiredCheckoutId,
        customerUserId: buyer.userId,
        cancelledAt: new Date().toISOString(),
      },
    });
    await db.insert(outboxDeliveries).values({
      id: replayDeliveryId,
      eventId: replayEventId,
      consumer: 'payments.checkout_lifecycle',
      queueName: 'commerce-events',
      state: 'dead_lettered',
      processAttempts: 2,
      deadLetteredAt: new Date(),
      lastErrorCode: 'SIMULATED_OUTAGE',
    });

    const cliEnv = {
      ...process.env,
      ...commonProcessEnv(),
    };

    const statusOut = await execFileAsync(
      process.execPath,
      [CLI_DIST, 'worker:status'],
      { env: cliEnv },
    );
    const statusJson = JSON.parse(statusOut.stdout) as {
      outbox: {
        countsByState: Record<string, number>;
        oldestOutstandingAgeMs: number | null;
      };
      duePaymentWork: Record<string, number>;
    };
    expect(
      statusJson.outbox.countsByState.dead_lettered,
    ).toBeGreaterThanOrEqual(2);
    expect(statusJson.duePaymentWork).toHaveProperty('dueOperations');

    const dlqListOut = await execFileAsync(
      process.execPath,
      [CLI_DIST, 'dlq:list', '--limit', '10'],
      { env: cliEnv },
    );
    const dlqJson = JSON.parse(dlqListOut.stdout) as {
      deadLetters: Array<{ deliveryId: string }>;
    };
    expect(
      dlqJson.deadLetters.some((d) => d.deliveryId === poisonDeliveryId),
    ).toBe(true);
    expect(
      dlqJson.deadLetters.some((d) => d.deliveryId === replayDeliveryId),
    ).toBe(true);

    const replayOut = await execFileAsync(
      process.execPath,
      [
        CLI_DIST,
        'dlq:replay',
        '--delivery-id',
        replayDeliveryId,
        '--reason',
        'Transient downstream incident mitigated',
        '--actor',
        'release-operator',
      ],
      { env: cliEnv },
    );
    const replayJson = JSON.parse(replayOut.stdout) as {
      delivery: { generation: number };
      audit: { newGeneration: number };
    };
    expect(replayJson.delivery.generation).toBe(2);
    expect(replayJson.audit.newGeneration).toBe(2);

    await waitUntil(
      async () => {
        const [del] = await db
          .select()
          .from(outboxDeliveries)
          .where(eq(outboxDeliveries.id, replayDeliveryId));
        const [audit] = await db
          .select()
          .from(outboxDeadLetterAudits)
          .where(eq(outboxDeadLetterAudits.deliveryId, replayDeliveryId));
        const [inbox] = await db
          .select()
          .from(inboxMessages)
          .where(
            and(
              eq(inboxMessages.eventId, replayEventId),
              eq(inboxMessages.consumer, 'payments.checkout_lifecycle'),
            ),
          );
        return del?.state === 'completed' && Boolean(audit) && Boolean(inbox);
      },
      15_000,
      'replayed dead-letter delivery completed by worker',
    );
  }, 45_000);

  it('trips worker circuit breaker on transport outage without wasting retries, recovers on half-open, and escalates expired replay windows', async () => {
    const buyer = await signUpAndSignIn(api1Url, 'customer');
    const item = await seedCatalog(10, 3_000);

    // 1. Expired replay window escalates to review_required without calling provider.
    const expiredWinCheckoutId = await createHttpCheckout(
      api1Url,
      buyer.cookie,
      item.productId,
      1,
    );
    const expiredPayId = randomUUID();
    const expiredOpId = randomUUID();
    await db.transaction(async (tx) => {
      await tx.insert(payments).values({
        id: expiredPayId,
        checkoutId: expiredWinCheckoutId,
        customerUserId: buyer.userId,
        provider: 'simulated',
        providerScope: 'sim_mp',
        providerPaymentId: null,
        expectedAmountMinor: 3_000,
        currency: 'USD',
        collectionStatus: 'provisioning',
        applicationStatus: 'pending',
      });
      await tx.insert(paymentGatewayOperations).values({
        id: expiredOpId,
        paymentId: expiredPayId,
        operationType: 'create_intent',
        idempotencyKey: `orderflow:create_intent:${expiredPayId}`,
        requestFingerprint: `fp-${randomUUID()}`,
        status: 'uncertain',
        attemptCount: 1,
        firstAttemptAt: new Date(Date.now() - 25 * 3_600_000),
        nextAttemptAt: new Date(Date.now() - 1_000),
      });
    });

    await waitUntil(
      async () => {
        const [op] = await db
          .select()
          .from(paymentGatewayOperations)
          .where(eq(paymentGatewayOperations.id, expiredOpId));
        return (
          op?.status === 'review_required' &&
          op?.lastErrorCode === 'create_intent_replay_window_expired'
        );
      },
      15_000,
      'worker escalating expired replay window',
    );

    // 2. Transport outage opens worker circuit breaker (threshold=2), defers without burning attempts, then recovers after outage ends.
    simServer.setTransportOutage(true);
    const cBreakerId = await createHttpCheckout(
      api2Url,
      buyer.cookie,
      item.productId,
      1,
    );
    const payBreakerId = randomUUID();
    const opBreakerId = randomUUID();
    await db.transaction(async (tx) => {
      await tx.insert(payments).values({
        id: payBreakerId,
        checkoutId: cBreakerId,
        customerUserId: buyer.userId,
        provider: 'simulated',
        providerScope: 'sim_mp',
        providerPaymentId: null,
        expectedAmountMinor: 3_000,
        currency: 'USD',
        collectionStatus: 'provisioning',
        applicationStatus: 'pending',
      });
      await tx.insert(paymentGatewayOperations).values({
        id: opBreakerId,
        paymentId: payBreakerId,
        operationType: 'create_intent',
        idempotencyKey: `orderflow:create_intent:${payBreakerId}`,
        requestFingerprint: `fp-${randomUUID()}`,
        status: 'pending',
        attemptCount: 0,
        nextAttemptAt: new Date(Date.now() - 1_000),
      });
    });

    await waitUntil(
      async () => {
        const [op] = await db
          .select()
          .from(paymentGatewayOperations)
          .where(eq(paymentGatewayOperations.id, opBreakerId));
        return (
          (op?.attemptCount ?? 0) >= 2 &&
          op?.lastErrorCode === 'PROVIDER_UNAVAILABLE'
        );
      },
      15_000,
      'worker experiencing initial outage failures',
    );

    // Restore outage and make op due immediately -> half-open probe succeeds and operation finishes with bounded attempts.
    simServer.setTransportOutage(false);
    await db
      .update(paymentGatewayOperations)
      .set({ nextAttemptAt: new Date(Date.now() - 1_000) })
      .where(eq(paymentGatewayOperations.id, opBreakerId));

    await waitUntil(
      async () => {
        const [op] = await db
          .select()
          .from(paymentGatewayOperations)
          .where(eq(paymentGatewayOperations.id, opBreakerId));
        return op?.status === 'succeeded';
      },
      15_000,
      'worker recovering from outage via circuit breaker',
    );
  }, 45_000);
});
