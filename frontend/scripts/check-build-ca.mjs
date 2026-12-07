import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';

try {
  const bundle = readFileSync(process.argv[2], 'utf8');
  const certificates = bundle.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
  if (!certificates || /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(bundle)) {
    throw new Error('Expected a certificate-only bundle');
  }
  for (const certificate of certificates) new X509Certificate(certificate);
} catch {
  console.error('ml_build_ca must be a PEM CA bundle');
  process.exitCode = 1;
}
