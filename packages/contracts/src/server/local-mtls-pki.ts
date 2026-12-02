import crypto, { type KeyObject } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export type MtlsPrincipalName =
  | 'identity-service'
  | 'web-bff'
  | 'notification-service'
  | 'cinema-core';

export interface GeneratedMtlsLeafCert {
  certPem: string;
  keyPem: string;
}

export interface GeneratedMtlsBundle {
  ca: GeneratedMtlsLeafCert;
  'identity-service': GeneratedMtlsLeafCert;
  'web-bff': GeneratedMtlsLeafCert;
  'notification-service': GeneratedMtlsLeafCert;
  'cinema-core': GeneratedMtlsLeafCert;
}

function encodeDerLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeDerLength(content.length), content]);
}

function derSequence(items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInteger(bufOrNum: number | Buffer): Buffer {
  let buf: Buffer;
  if (typeof bufOrNum === 'number') {
    const hex = bufOrNum.toString(16);
    buf = Buffer.from(hex.length % 2 === 1 ? `0${hex}` : hex, 'hex');
  } else {
    buf = Buffer.from(bufOrNum);
  }
  while (buf.length > 1 && buf[0] === 0 && (buf[1]! & 0x80) === 0) {
    buf = buf.subarray(1);
  }
  if (buf[0]! & 0x80) {
    buf = Buffer.concat([Buffer.from([0x00]), buf]);
  }
  return derTag(0x02, buf);
}

function derBoolean(val: boolean): Buffer {
  return derTag(0x01, Buffer.from([val ? 0xff : 0x00]));
}

function derBitString(buf: Buffer, unusedBits = 0): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), buf]));
}

function derOctetString(buf: Buffer): Buffer {
  return derTag(0x04, buf);
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map((p) => Number.parseInt(p, 10));
  const out = [40 * parts[0]! + parts[1]!];
  for (let i = 2; i < parts.length; i += 1) {
    let val = parts[i]!;
    const stack = [val & 0x7f];
    while ((val >>= 7) > 0) {
      stack.unshift(0x80 | (val & 0x7f));
    }
    out.push(...stack);
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtf8(str: string): Buffer {
  return derTag(0x0c, Buffer.from(str, 'utf8'));
}

function derUtcTime(date: Date): Buffer {
  const yy = String(date.getUTCFullYear() % 100).padStart(2, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mi = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}

function derExplicit(tagNum: number, inner: Buffer): Buffer {
  return derTag(0xa0 | tagNum, inner);
}

function derExtension(oid: string, critical: boolean, extValueDer: Buffer): Buffer {
  const items: Buffer[] = [derOid(oid)];
  if (critical) items.push(derBoolean(true));
  items.push(derOctetString(extValueDer));
  return derSequence(items);
}

function encodeCnRdn(commonName: string): Buffer {
  return derSequence([derSet([derSequence([derOid('2.5.4.3'), derUtf8(commonName)])])]);
}

function toPem(label: string, derBuf: Buffer): string {
  const b64 = derBuf.toString('base64');
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

function extractSubjectKeyId(spkiDer: Buffer): Buffer {
  return crypto.createHash('sha1').update(spkiDer).digest();
}

function buildSanExtension(dnsNames: string[], ips: string[]): Buffer {
  const entries: Buffer[] = [];
  for (const host of dnsNames) {
    entries.push(derTag(0x82, Buffer.from(host, 'ascii')));
  }
  for (const ip of ips) {
    if (net.isIPv4(ip)) {
      const octets = ip.split('.').map((n) => Number.parseInt(n, 10));
      entries.push(derTag(0x87, Buffer.from(octets)));
    }
  }
  return derExtension('2.5.29.17', false, derSequence(entries));
}

function issueSignedCertificate(params: {
  commonName: string;
  issuerName: string;
  issuerPrivateKey: KeyObject;
  issuerKeyId?: Buffer;
  subjectPublicKey: KeyObject;
  isCa: boolean;
  dnsNames?: string[];
  ips?: string[];
  extKeyUsageOids?: string[];
  validDays?: number;
}): { certPem: string; subjectKeyId: Buffer } {
  const {
    commonName,
    issuerName,
    issuerPrivateKey,
    issuerKeyId,
    subjectPublicKey,
    isCa,
    dnsNames = [],
    ips = [],
    extKeyUsageOids = [],
    validDays = 365,
  } = params;

  const spkiDer = subjectPublicKey.export({ type: 'spki', format: 'der' });
  const subjectKeyId = extractSubjectKeyId(spkiDer);
  const effectiveIssuerKeyId = isCa ? subjectKeyId : issuerKeyId!;

  const now = new Date();
  const notBefore = new Date(now.getTime() - 60_000);
  const notAfter = new Date(now.getTime() + validDays * 86_400_000);
  const serial = crypto.randomBytes(12);
  serial[0]! &= 0x7f;
  if (serial[0] === 0) serial[0] = 0x01;

  // ecdsa-with-SHA256 (1.2.840.10045.4.3.2) without NULL params (RFC 5758)
  const sigAlg = derSequence([derOid('1.2.840.10045.4.3.2')]);

  const extensions: Buffer[] = [
    derExtension('2.5.29.19', true, isCa ? derSequence([derBoolean(true)]) : derSequence([])),
    derExtension(
      '2.5.29.15',
      true,
      isCa
        ? derBitString(Buffer.from([0x86]), 1)
        : dnsNames.length > 0
          ? derBitString(Buffer.from([0xa0]), 5)
          : derBitString(Buffer.from([0x80]), 7)
    ),
    derExtension('2.5.29.14', false, derOctetString(subjectKeyId)),
    derExtension('2.5.29.35', false, derSequence([derTag(0x80, effectiveIssuerKeyId)])),
  ];

  if (extKeyUsageOids.length > 0) {
    extensions.push(
      derExtension(
        '2.5.29.37',
        false,
        derSequence(extKeyUsageOids.map((oid) => derOid(oid)))
      )
    );
  }
  if (dnsNames.length > 0 || ips.length > 0) {
    extensions.push(buildSanExtension(dnsNames, ips));
  }

  const tbsCertificate = derSequence([
    derExplicit(0, derInteger(2)),
    derInteger(serial),
    sigAlg,
    encodeCnRdn(issuerName),
    derSequence([derUtcTime(notBefore), derUtcTime(notAfter)]),
    encodeCnRdn(commonName),
    spkiDer,
    derExplicit(3, derSequence(extensions)),
  ]);

  const signature = crypto.sign('sha256', tbsCertificate, issuerPrivateKey);
  const certDer = derSequence([tbsCertificate, sigAlg, derBitString(signature, 0)]);

  return {
    certPem: toPem('CERTIFICATE', certDer),
    subjectKeyId,
  };
}

/**
 * Generates an ephemeral ECDSA P-256 CA + signed server/client mTLS certificate bundle in memory
 * for local Docker prod-like evaluation and integration tests (never for public production PKI).
 */
export function generateMtlsBundleInMemory(
  options: { validDays?: number } = {}
): GeneratedMtlsBundle {
  const validDays = options.validDays ?? 365;
  const caPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const caCert = issueSignedCertificate({
    commonName: 'Cinora Internal Evaluation CA',
    issuerName: 'Cinora Internal Evaluation CA',
    issuerPrivateKey: caPair.privateKey,
    subjectPublicKey: caPair.publicKey,
    isCa: true,
    validDays,
  });

  const makeLeaf = (leafSpec: {
    cn: string;
    dnsNames?: string[];
    ips?: string[];
    extKeyUsageOids: string[];
  }): GeneratedMtlsLeafCert => {
    const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const issued = issueSignedCertificate({
      commonName: leafSpec.cn,
      issuerName: 'Cinora Internal Evaluation CA',
      issuerPrivateKey: caPair.privateKey,
      issuerKeyId: caCert.subjectKeyId,
      subjectPublicKey: pair.publicKey,
      isCa: false,
      dnsNames: leafSpec.dnsNames ?? [],
      ips: leafSpec.ips ?? [],
      extKeyUsageOids: leafSpec.extKeyUsageOids,
      validDays,
    });
    return {
      certPem: issued.certPem,
      keyPem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    };
  };

  return {
    ca: {
      certPem: caCert.certPem,
      keyPem: caPair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    },
    'identity-service': makeLeaf({
      cn: 'identity-service',
      dnsNames: ['identity-service', 'identity.internal', 'localhost', 'host.docker.internal'],
      ips: ['127.0.0.1'],
      extKeyUsageOids: ['1.3.6.1.5.5.7.3.1'],
    }),
    'web-bff': makeLeaf({
      cn: 'web-bff',
      extKeyUsageOids: ['1.3.6.1.5.5.7.3.2'],
    }),
    'notification-service': makeLeaf({
      cn: 'notification-service',
      extKeyUsageOids: ['1.3.6.1.5.5.7.3.2'],
    }),
    'cinema-core': makeLeaf({
      cn: 'cinema-core',
      extKeyUsageOids: ['1.3.6.1.5.5.7.3.2'],
    }),
  };
}

const PRINCIPALS: readonly MtlsPrincipalName[] = [
  'identity-service',
  'web-bff',
  'notification-service',
  'cinema-core',
];

/**
 * Writes a local evaluation mTLS PKI bundle (CA + service certs/keys) to `outputDir`.
 */
export function writeMtlsBundleToDirectory(
  outputDir: string,
  options: { validDays?: number } = {}
): GeneratedMtlsBundle {
  fs.mkdirSync(outputDir, { recursive: true });
  const bundle = generateMtlsBundleInMemory(options);
  fs.writeFileSync(path.join(outputDir, 'ca.crt'), bundle.ca.certPem, 'utf8');
  fs.writeFileSync(path.join(outputDir, 'ca.key'), bundle.ca.keyPem, {
    encoding: 'utf8',
    mode: 0o600,
  });
  for (const name of PRINCIPALS) {
    fs.writeFileSync(path.join(outputDir, `${name}.crt`), bundle[name].certPem, 'utf8');
    fs.writeFileSync(path.join(outputDir, `${name}.key`), bundle[name].keyPem, {
      encoding: 'utf8',
      mode: 0o600,
    });
  }
  return bundle;
}
