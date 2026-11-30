import appConfig from './app.config.js';
import authConfig from './auth.config.js';
import databaseConfig from './database.config.js';
import httpConfig from './http.config.js';
import loggingConfig from './logging.config.js';
import mailConfig from './mail.config.js';
import redisConfig from './redis.config.js';
import securityConfig from './security.config.js';
import throttlingConfig from './throttling.config.js';

export const configs = {
  appConfig,
  authConfig,
  databaseConfig,
  httpConfig,
  loggingConfig,
  mailConfig,
  redisConfig,
  securityConfig,
  throttlingConfig,
};

export const configurations = Object.values(configs);

export {
  appConfig,
  authConfig,
  databaseConfig,
  httpConfig,
  loggingConfig,
  mailConfig,
  redisConfig,
  securityConfig,
  throttlingConfig,
};
