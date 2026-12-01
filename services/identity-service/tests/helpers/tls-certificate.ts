import { generateKeyPairSync, sign } from 'node:crypto';

function der(tag: number, payload: Buffer): Buffer {
  if (payload.length < 128) {
    return Buffer.concat([Buffer.from([tag, payload.length]), payload]);
  }
  const sizeHex = payload.length.toString(16).padStart(Math.ceil(payload.length.toString(16).length / 2) * 2, '0');
  const lengthBytes = Buffer.from(sizeHex, 'hex');
  return Buffer.concat([Buffer.from([tag, 0x80 | lengthBytes.length]), lengthBytes, payload]);
}

function sequence(...parts: Buffer[]): Buffer {
  return der(0x30, Buffer.concat(parts));
}

/** Creates an ephemeral, self-signed trust anchor for loopback TLS tests only. */
export function createTestIdentityCertificate({
  dnsNames = ['localhost'],
  includeLoopbackIp = true,
}: { dnsNames?: string[]; includeLoopbackIp?: boolean } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const signatureAlgorithm = Buffer.from('300a06082a8648ce3d040302', 'hex');
  const name = Buffer.from('30143112301006035504030c096c6f63616c686f7374', 'hex');
  const validity = sequence(
    der(0x17, Buffer.from('250101000000Z')),
    der(0x17, Buffer.from('350101000000Z'))
  );
  const basicConstraints = sequence(
    Buffer.from('0603551d13', 'hex'),
    Buffer.from('0101ff', 'hex'),
    der(0x04, Buffer.from('30030101ff', 'hex'))
  );
  const sanEntries = dnsNames.map((name) => der(0x82, Buffer.from(name, 'ascii')));
  if (includeLoopbackIp) sanEntries.push(der(0x87, Buffer.from([127, 0, 0, 1])));
  const extensions = [basicConstraints];
  if (sanEntries.length > 0) {
    extensions.push(sequence(Buffer.from('0603551d11', 'hex'), der(0x04, sequence(...sanEntries))));
  }
  const tbs = sequence(
    der(0xa0, Buffer.from('020102', 'hex')),
    Buffer.from('020101', 'hex'),
    signatureAlgorithm,
    name,
    validity,
    name,
    publicKey.export({ format: 'der', type: 'spki' }),
    der(0xa3, sequence(...extensions))
  );
  const signature = sign('sha256', tbs, privateKey);
  const certificate = sequence(
    tbs,
    signatureAlgorithm,
    der(0x03, Buffer.concat([Buffer.from([0]), signature]))
  );
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${certificate.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
  };
}
