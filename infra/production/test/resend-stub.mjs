import { writeFile } from 'node:fs/promises';

const fetchUpstream = globalThis.fetch;
globalThis.fetch = async (url, request) => {
  if (String(url) !== 'https://api.resend.com/emails') {
    return fetchUpstream(url, request);
  }

  const headers = new Headers(request.headers);
  const { to, subject } = JSON.parse(request.body);
  if (
    request.method !== 'POST' ||
    headers.get('authorization') !== `Bearer ${process.env.RESEND_API_KEY}` ||
    to.length !== 1 ||
    !to[0].includes('rehearsal@example.test') ||
    subject !== 'Verify your email address'
  ) {
    return Response.json({ name: 'invalid_request' }, { status: 422 });
  }

  await writeFile('/tmp/resend-verification-observed', '', { mode: 0o600 });
  return Response.json({ id: 'isolated-verification' });
};
