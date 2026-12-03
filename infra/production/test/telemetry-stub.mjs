import { createServer } from 'node:http';

const observed = new Set();
createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/versions') {
    response.writeHead(200, { 'content-type': 'application/json' });
    return response.end(JSON.stringify([...observed]));
  }
  if (request.method !== 'POST' || request.url !== '/v1/metrics') {
    response.writeHead(404);
    return response.end();
  }

  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 1_048_576) throw new Error('metrics payload too large');
      chunks.push(chunk);
    }
    const payload = JSON.parse(Buffer.concat(chunks));
    for (const { resource } of payload.resourceMetrics ?? []) {
      const attributes = new Map(
        resource.attributes.map(({ key, value }) => [key, value.stringValue]),
      );
      const role = attributes.get('service.name');
      const version = attributes.get('service.version');
      if (
        ['orderflow-api', 'orderflow-worker'].includes(role) &&
        /^[A-Za-z0-9._+-]{1,64}$/.test(version) &&
        observed.size < 8
      ) {
        observed.add(`${role}:${version}`);
      }
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    return response.end('{}');
  } catch {
    response.writeHead(400);
    return response.end();
  }
}).listen(4318, '0.0.0.0');
