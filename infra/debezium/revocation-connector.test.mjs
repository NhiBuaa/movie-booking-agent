import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const CONNECTOR_PATH = fileURLToPath(
  new URL('./identity-revocation-outbox-connector.json', import.meta.url)
);

test('revocation Debezium connector enforces dedicated slot, snapshot filter, and HeaderFrom op copy before EventRouter (R5)', () => {
  const raw = fs.readFileSync(CONNECTOR_PATH, 'utf8');
  const parsed = JSON.parse(raw);
  const cfg = parsed.config;

  assert.equal(parsed.name, 'identity-revocation-outbox-connector');
  assert.equal(cfg['database.user'], 'identity_cdc');
  assert.equal(cfg['database.password'], '${env:IDENTITY_CDC_PASSWORD}');
  assert.equal(cfg['publication.name'], 'identity_revocation_outbox_pub');
  assert.equal(cfg['publication.autocreate.mode'], 'disabled');
  assert.equal(cfg['slot.name'], 'debezium_identity_revocation_outbox_slot');
  assert.notEqual(cfg['slot.name'], 'debezium_identity_outbox_slot');

  const overrideSql = cfg['snapshot.select.statement.overrides.public.outbox_events'];
  assert.match(overrideSql, /"aggregate_type"\s*=\s*'revocation'/);
  assert.match(overrideSql, /"revocation_seq"\s+IS\s+NOT\s+NULL/);

  assert.equal(cfg['header.converter'], 'org.apache.kafka.connect.storage.SimpleHeaderConverter');
  assert.equal(cfg['transforms'], 'copyCdcOpHeader,outbox');
  assert.equal(
    cfg['transforms.copyCdcOpHeader.type'],
    'org.apache.kafka.connect.transforms.HeaderFrom$Value'
  );
  assert.equal(cfg['transforms.copyCdcOpHeader.fields'], 'op');
  assert.equal(cfg['transforms.copyCdcOpHeader.headers'], 'x-cdc-op');
  assert.equal(cfg['transforms.copyCdcOpHeader.operation'], 'copy');
  assert.equal(cfg['transforms.copyCdcOpHeader.predicate'], 'isConnectorHeartbeat');
  assert.equal(cfg['transforms.copyCdcOpHeader.negate'], 'true');
  assert.equal(cfg['transforms.outbox.type'], 'io.debezium.transforms.outbox.EventRouter');
  assert.equal(cfg['transforms.outbox.route.topic.replacement'], 'outbox.event.${routedByValue}');
});
