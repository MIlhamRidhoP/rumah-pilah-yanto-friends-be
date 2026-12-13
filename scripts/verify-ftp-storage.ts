import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { Client } from 'basic-ftp';
import { config as loadEnv } from 'dotenv';

loadEnv({ path: '.env.prod' });

async function main() {
  const host = process.env.FTP_HOST;
  const port = Number(process.env.FTP_PORT ?? 21);
  const user = process.env.FTP_USER;
  const password = process.env.FTP_PASSWORD;
  const publicBaseUrl = (process.env.STATICS_PUBLIC_URL ?? '').replace(/\/$/, '');

  if (!host || !user || !password || !publicBaseUrl) {
    throw new Error('Set FTP_HOST, FTP_USER, FTP_PASSWORD, STATICS_PUBLIC_URL in .env.prod before running this script.');
  }

  const key = `_healthcheck/${Date.now()}-${randomBytes(4).toString('hex')}.txt`;
  const folder = key.slice(0, key.lastIndexOf('/'));
  const filename = key.slice(key.lastIndexOf('/') + 1);
  const content = Buffer.from(`FTP storage healthcheck at ${new Date().toISOString()}\n`);

  const client = new Client();
  client.ftp.verbose = true;
  try {
    await client.access({ host, port, user, password, secure: false });
    await client.ensureDir(folder);
    await client.uploadFrom(Readable.from(content), filename);
  } finally {
    client.close();
  }

  console.log(`\nUploaded test file. Verify it is publicly reachable at:\n${publicBaseUrl}/${key}\n`);
}

main().catch((error) => {
  console.error('FTP healthcheck failed:', error);
  process.exit(1);
});
