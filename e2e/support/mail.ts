import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

// The API's local mail transport writes each message as an .eml file. Tests
// read links from there instead of editing the database.
const DIRECTORY =
  process.env.E2E_MAIL_DIRECTORY ??
  join(import.meta.dirname, '../../apps/api/var/mail');

function decodeQuotedPrintable(text: string): string {
  return text
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-F]{2})/g, (_, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    );
}

/** Waits for the newest message to `to` whose subject contains `subject`, and returns its first link. */
export async function waitForMailLink(
  to: string,
  subject: string,
  timeoutMs = 15_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const files = await readdir(DIRECTORY).catch(() => [] as string[]);
    const entries = await Promise.all(
      files
        .filter((f) => f.endsWith('.eml'))
        .map(async (f) => ({ f, t: (await stat(join(DIRECTORY, f))).mtimeMs })),
    );
    for (const { f } of entries.sort((a, b) => b.t - a.t)) {
      const raw = await readFile(join(DIRECTORY, f), 'utf8');
      const boundary = /\r?\n\r?\n/.exec(raw);
      if (!boundary) continue;
      const headerEnd = boundary.index;
      const head = raw.slice(0, headerEnd);
      if (
        !head.includes(to) ||
        !new RegExp(`^Subject: .*${subject}`, 'mi').test(head)
      )
        continue;
      const plain = decodeQuotedPrintable(raw.slice(headerEnd));
      const link = plain.match(/https?:\/\/[^\s<>"]+/)?.[0];
      if (link) return link.replace(/&amp;/g, '&');
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`No "${subject}" email for ${to}`);
}
