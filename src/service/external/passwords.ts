import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

const parameters = { N: 2 ** 17, r: 8, p: 1, maxmem: 160 * 1024 ** 2 };
const version = 'scrypt$v1$131072$8$1';
const dummySalt = randomBytes(16);
const dummyDigest = randomBytes(32);
export const externalPasswordRecord = /^scrypt\$v1\$131072\$8\$1\$[\w-]{22}\$[\w-]{43}$/;

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, parameters, (error, key) => error ? reject(error) : resolve(key));
  });
}

export async function hashExternalPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt);
  return `${version}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export async function verifyExternalPassword(password: string, record?: string): Promise<boolean> {
  const valid = record !== undefined && externalPasswordRecord.test(record);
  const salt = valid ? Buffer.from(record.split('$')[5] ?? '', 'base64url') : dummySalt;
  const expected = valid ? Buffer.from(record.split('$')[6] ?? '', 'base64url') : dummyDigest;
  const candidate = await derive(password, salt);
  return timingSafeEqual(candidate, expected) && valid;
}
