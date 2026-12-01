import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildIdentityOutboxConnectorPayload, registerConnectors } from './register-connectors.mjs';

const syntheticPassword = 'synthetic-connector-password';
const bootstrapPath = fileURLToPath(new URL('./register-connectors.mjs', import.meta.url));

test('connector registration uses the dedicated role and a Connect password reference', () => {
  const { config } = buildIdentityOutboxConnectorPayload({
    IDENTITY_DB_USER: 'unused-owner-fixture',
    IDENTITY_DB_PASSWORD: syntheticPassword,
  });
  assert.equal(config['database.user'], 'identity_cdc');
  assert.equal(config['database.password'], '${env:IDENTITY_CDC_PASSWORD}');
  assert.equal(JSON.stringify(config).includes(syntheticPassword), false);
});

test('connector diagnostics omit database credentials and preserve snapshot scope', () => {
  const output = execFileSync(process.execPath, [bootstrapPath, '--print-config'], {
    encoding: 'utf8',
    env: { ...process.env, IDENTITY_DB_PASSWORD: syntheticPassword },
  });
  assert.equal(output.includes(syntheticPassword), false);
  const { config } = JSON.parse(output);
  assert.equal(config['publication.name'], 'identity_outbox_pub');
  assert.match(config['snapshot.select.statement.overrides.public.outbox_events'], /'notification'/);
});

test('connector task failure reports its state without including upstream trace text', async (t) => {
  const responses = [
    Response.json([]),
    Response.json({}),
    Response.json({
      connector: { state: 'RUNNING' },
      tasks: [{ id: 0, state: 'FAILED', trace: syntheticPassword }],
    }),
  ];
  t.mock.method(globalThis, 'fetch', async () => responses.shift());
  await assert.rejects(
    registerConnectors({ DEBEZIUM_CONNECT_URL: 'http://127.0.0.1:9' }),
    (error) => /task 0/i.test(error.message) && !error.message.includes(syntheticPassword)
  );
});
