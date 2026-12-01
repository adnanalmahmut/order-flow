import appConfig from './app.config.js';
import authConfig from './auth.config.js';
import checkoutConfig from './checkout.config.js';
import databaseConfig from './database.config.js';
import httpConfig from './http.config.js';
import loggingConfig from './logging.config.js';
import mailConfig from './mail.config.js';
import observabilityConfig from './observability.config.js';
import paymentsConfig from './payments.config.js';
import queueConfig from './queue.config.js';
import redisConfig from './redis.config.js';
import securityConfig from './security.config.js';
import throttlingConfig from './throttling.config.js';

export const configs = {
  appConfig,
  authConfig,
  checkoutConfig,
  databaseConfig,
  httpConfig,
  loggingConfig,
  mailConfig,
  observabilityConfig,
  paymentsConfig,
  queueConfig,
  redisConfig,
  securityConfig,
  throttlingConfig,
};

export const configurations = Object.values(configs);

export {
  appConfig,
  authConfig,
  checkoutConfig,
  databaseConfig,
  httpConfig,
  loggingConfig,
  mailConfig,
  observabilityConfig,
  paymentsConfig,
  queueConfig,
  redisConfig,
  securityConfig,
  throttlingConfig,
};
