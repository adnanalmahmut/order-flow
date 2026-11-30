import appConfig from './app.config.js';
import httpConfig from './http.config.js';
import loggingConfig from './logging.config.js';
import securityConfig from './security.config.js';

export const configs = {
  appConfig,
  httpConfig,
  loggingConfig,
  securityConfig,
};

export const configurations = Object.values(configs);

export { appConfig, httpConfig, loggingConfig, securityConfig };
