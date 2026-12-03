function url(value, protocols) {
  const parsed = typeof value === 'string' ? URL.parse(value) : null;
  return parsed?.hostname && protocols.includes(parsed.protocol)
    ? parsed
    : null;
}

function endpoint(value) {
  return (
    value &&
    `${value.hostname.toLowerCase().replace(/\.$/, '')}:${value.port || '6379'}`
  );
}

// Validate production-image policy before loading Nest, telemetry or remote clients.
export function validateRuntimeEnvironment(env) {
  const invalid = [];
  const require = (key, accepted) => {
    if (!accepted) invalid.push(key);
  };

  require('NODE_ENV', ['production', 'staging'].includes(env.NODE_ENV));
  require('BETTER_AUTH_URL', url(env.BETTER_AUTH_URL, ['https:']));
  const origins = (env.TRUSTED_ORIGINS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  require('TRUSTED_ORIGINS', origins.length > 0 &&
    origins.every((value) => url(value, ['https:'])?.origin === value));
  const secret = env.BETTER_AUTH_SECRET?.trim() ?? '';
  require('BETTER_AUTH_SECRET', secret.length >= 32 &&
    new Set(secret).size >= 12 &&
    !/^(development|test[-_]|change[-_]?me|replace[-_]?me|example|placeholder)/i.test(
      secret,
    ));
  require('DATABASE_URL', url(env.DATABASE_URL, ['postgres:', 'postgresql:']));
  const redis = url(env.REDIS_URL, ['redis:', 'rediss:']);
  const queue = url(env.QUEUE_REDIS_URL, ['redis:', 'rediss:']);
  require('REDIS_URL', redis);
  require('QUEUE_REDIS_URL', queue && endpoint(redis) !== endpoint(queue));
  require('MAIL_TRANSPORT', ['resend', 'ses'].includes(env.MAIL_TRANSPORT));
  require('PAYMENTS_PROVIDER', ['disabled', 'stripe_test'].includes(
    env.PAYMENTS_PROVIDER,
  ));
  require('LOG_PRETTY', env.LOG_PRETTY === undefined ||
    env.LOG_PRETTY === 'false');
  require('HTTP_TRUST_PROXY', env.HTTP_TRUST_PROXY !== 'true');
  require('OTEL_SDK_DISABLED', ['true', 'false'].includes(
    env.OTEL_SDK_DISABLED,
  ));
  if (env.OTEL_SDK_DISABLED === 'false') {
    require('OTEL_EXPORTER_OTLP_ENDPOINT', url(
      env.OTEL_EXPORTER_OTLP_ENDPOINT,
      ['http:', 'https:'],
    ));
  }
  if (invalid.length > 0) {
    throw new Error(
      `Invalid production runtime configuration: ${invalid.join(', ')}`,
    );
  }
}
