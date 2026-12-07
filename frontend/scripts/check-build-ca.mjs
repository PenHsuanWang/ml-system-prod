import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';

try {
  const bundle = readFileSync(process.argv[2], 'utf8');
  const pattern = /^-----BEGIN CERTIFICATE-----\r?\n[ \t\r\nA-Za-z0-9+/=]+^-----END CERTIFICATE-----\r?$/gm;
  const certificates = bundle.match(pattern);
  if (!certificates || bundle.replace(pattern, '').trim()) {
    throw new Error('Expected a certificate-only bundle');
  }
  for (const certificate of certificates) new X509Certificate(certificate);
} catch {
  console.error('ml_build_ca must be a PEM CA bundle');
  process.exitCode = 1;
}
