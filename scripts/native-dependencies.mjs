import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

// Keep the receipt with the installed tree so replacing node_modules invalidates it.
const receipt = 'node_modules/.nookframe-native-dependencies';
const hash = createHash('sha256');
for (const file of ['package.json', 'package-lock.json']) {
  hash.update(file).update('\0').update(readFileSync(file)).update('\0');
}
const fingerprint = `${hash.update(process.versions.modules).digest('hex')}\n`;
if (process.argv[2] === 'record') {
  writeFileSync(receipt, fingerprint, { mode: 0o600 });
} else if (process.argv[2] === 'check') {
  try {
    if (readFileSync(receipt, 'utf8') !== fingerprint) process.exitCode = 1;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    process.exitCode = 1;
  }
} else {
  throw new Error('Expected check or record');
}
