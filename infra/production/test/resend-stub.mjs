import { writeFile } from 'node:fs/promises';

const fetchUpstream = globalThis.fetch;
globalThis.fetch = async (url, request) => {
  if (String(url) !== 'https://api.resend.com/emails') {
    return fetchUpstream(url, request);
  }

  const headers = new Headers(request.headers);
  const { to, subject, text } = JSON.parse(request.body);
  if (
    request.method !== 'POST' ||
    headers.get('authorization') !== `Bearer ${process.env.RESEND_API_KEY}` ||
    to.length !== 1 ||
    !to[0].includes('rehearsal@example.test')
  ) {
    return Response.json({ name: 'invalid_request' }, { status: 422 });
  }

  const link = URL.parse(text.match(/https:\/\/[^\s]+/)?.[0] ?? '');
  if (link?.origin !== 'https://api.example.test') {
    return Response.json({ name: 'unexpected_link' }, { status: 422 });
  }
  if (
    subject === 'Verify your email address' &&
    link.pathname === '/api/auth/verify-email'
  ) {
    await writeFile('/tmp/resend-verification-observed', link.href, {
      mode: 0o600,
    });
  } else if (
    subject === 'Reset your password' &&
    link.pathname.startsWith('/api/auth/reset-password/')
  ) {
    await writeFile('/tmp/resend-reset-observed', link.href, { mode: 0o600 });
  } else {
    return Response.json({ name: 'unexpected_email' }, { status: 422 });
  }
  return Response.json({ id: 'isolated-email' });
};
