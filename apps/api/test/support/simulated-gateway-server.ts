import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { PaymentGatewayError } from '../../src/modules/payments/gateways/payment-gateway.contract.js';
import {
  SimulatedGatewayStore,
  SimulatedPaymentGateway,
} from '../../src/modules/payments/gateways/simulated.gateway.js';

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text.length > 0 ? JSON.parse(text) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const encoded = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(encoded),
  });
  res.end(encoded);
}

export class SimulatedGatewayHttpServer {
  readonly store: SimulatedGatewayStore;
  private readonly gateway: SimulatedPaymentGateway;
  private server: Server | null = null;
  private port = 0;
  private delayMs = 0;
  private outageEnabled = false;
  private requestHook:
    | ((
        path: string,
        body: Record<string, unknown>,
        req: IncomingMessage,
        res: ServerResponse,
      ) => Promise<void> | void)
    | null = null;
  private afterHook:
    | ((
        path: string,
        body: Record<string, unknown>,
        req: IncomingMessage,
        res: ServerResponse,
      ) => Promise<void> | void)
    | null = null;

  constructor(providerScope = 'sim_default') {
    this.store = new SimulatedGatewayStore(providerScope);
    this.gateway = new SimulatedPaymentGateway(this.store);
  }

  get url(): string {
    if (!this.server) {
      throw new Error('SimulatedGatewayHttpServer is not listening');
    }
    return `http://127.0.0.1:${this.port}`;
  }

  setDelayMs(ms: number): void {
    this.delayMs = Math.max(0, ms);
  }

  setTransportOutage(enabled: boolean): void {
    this.outageEnabled = enabled;
  }

  setRequestHook(
    hook:
      | ((
          path: string,
          body: Record<string, unknown>,
          req: IncomingMessage,
          res: ServerResponse,
        ) => Promise<void> | void)
      | null,
  ): void {
    this.requestHook = hook;
  }

  setAfterHook(
    hook:
      | ((
          path: string,
          body: Record<string, unknown>,
          req: IncomingMessage,
          res: ServerResponse,
        ) => Promise<void> | void)
      | null,
  ): void {
    this.afterHook = hook;
  }

  async start(): Promise<string> {
    if (this.server) return this.url;

    this.server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', () => {
        const addr = this.server!.address() as AddressInfo;
        this.port = addr.port;
        resolve();
      });
    });

    return this.url;
  }

  async close(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    try {
      const path = (req.url ?? '/').split('?')[0] ?? '/';
      if (req.method === 'GET' && path === '/health') {
        writeJson(res, 200, { ok: true, scope: this.store.providerScope });
        return;
      }

      if (req.method !== 'POST') {
        writeJson(res, 405, {
          code: 'METHOD_NOT_ALLOWED',
          retryable: false,
          uncertain: false,
        });
        return;
      }

      const body = (await readJsonBody(req)) as Record<string, unknown>;
      if (this.requestHook) {
        await this.requestHook(path, body, req, res);
        if (res.destroyed || res.writableEnded) return;
      }

      if (this.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.delayMs));
      }

      if (this.outageEnabled) {
        writeJson(res, 503, {
          code: 'PROVIDER_UNAVAILABLE',
          retryable: true,
          uncertain: false,
          message: 'Simulated gateway transport outage',
        });
        return;
      }

      let result: unknown;
      switch (path) {
        case '/v1/payment-intents':
          result = await this.gateway.createPaymentIntent(body as never);
          break;
        case '/v1/payment-intents/retrieve':
          result = await this.gateway.retrievePaymentIntent(body as never);
          break;
        case '/v1/payment-intents/cancel':
          result = await this.gateway.cancelPaymentIntent(body as never);
          break;
        case '/v1/refunds':
          result = await this.gateway.createCompensatingRefund(body as never);
          break;
        case '/v1/refunds/retrieve':
          result = await this.gateway.retrieveRefund(body as never);
          break;
        default:
          writeJson(res, 404, {
            code: 'PROVIDER_OBJECT_NOT_FOUND',
            retryable: false,
            uncertain: false,
          });
          return;
      }

      if (this.afterHook) {
        await this.afterHook(path, body, req, res);
        if (res.destroyed || res.writableEnded) return;
      }

      writeJson(res, 200, result);
    } catch (error) {
      if (error instanceof PaymentGatewayError) {
        writeJson(res, error.retryable ? 503 : 422, {
          code: error.code,
          retryable: error.retryable,
          uncertain: error.uncertain,
          message: error.message,
        });
        return;
      }

      writeJson(res, 500, {
        code: 'PROVIDER_UNEXPECTED_ERROR',
        retryable: true,
        uncertain: true,
        message: error instanceof Error ? error.message : 'unknown_error',
      });
    }
  }
}
