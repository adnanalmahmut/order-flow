import appConfig from './app.config.js';
import databaseConfig from './database.config.js';
import httpConfig from './http.config.js';
import loggingConfig from './logging.config.js';
import redisConfig from './redis.config.js';
import securityConfig from './security.config.js';
import throttlingConfig from './throttling.config.js';

export const configs = {
  appConfig,
  databaseConfig,
  httpConfig,
  loggingConfig,
  redisConfig,
  securityConfig,
  throttlingConfig,
};

export const configurations = Object.values(configs);

export {
  appConfig,
  databaseConfig,
  httpConfig,
  loggingConfig,
  redisConfig,
  securityConfig,
  throttlingConfig,
};
