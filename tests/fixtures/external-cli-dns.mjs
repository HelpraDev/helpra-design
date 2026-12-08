import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';

const original = dns.lookup;
const host = process.env.HELPRA_TEST_EXTERNAL_HOST;
dns.lookup = function (name, ...args) {
  return original(name === host ? '127.0.0.1' : name, ...args);
};
syncBuiltinESMExports();
