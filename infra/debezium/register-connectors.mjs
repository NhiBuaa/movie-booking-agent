import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_TEMPLATE_PATH =
  process.env.DEBEZIUM_CONNECTOR_TEMPLATE_PATH ?? path.join(currentDir, 'identity-outbox-connector.json');

class ConnectorFatalError extends Error {}

/**
 * Loads `identity-outbox-connector.json` as the single source of truth and injects
 * connection environment values via structured JSON serialization (`#1`, `#2`).
 */
export function buildIdentityOutboxConnectorPayload(
  env = process.env,
  sourcePath = DEFAULT_TEMPLATE_PATH
) {
  const rawJson = fs.readFileSync(sourcePath, 'utf8');
  const parsed = JSON.parse(rawJson);
  if (!parsed?.name || !parsed?.config || typeof parsed.config !== 'object') {
    throw new Error(`Invalid Debezium connector template at ${sourcePath}.`);
  }

  const dbHost = env.IDENTITY_DB_HOST?.trim() || 'postgres';
  const dbName = env.IDENTITY_DB_NAME?.trim() || 'identity_dev_test';

  const config = { ...parsed.config };
  const substitutions = {
    '${IDENTITY_DB_HOST}': dbHost,
    '${IDENTITY_DB_NAME}': dbName,
  };

  for (const [key, value] of Object.entries(config)) {
    if (typeof value === 'string' && value in substitutions) {
      config[key] = substitutions[value];
    }
  }

  if ('transforms.outbox.table.field.event.timestamp' in config) {
    throw new Error(
      'Forbidden config key transforms.outbox.table.field.event.timestamp detected; PostgreSQL created_at TIMESTAMPTZ causes Debezium EventRouter ClassCastException.'
    );
  }
  if (!config['snapshot.select.statement.overrides.public.outbox_events']?.includes('aggregate_type')) {
    throw new Error('Missing notification aggregate_type filter in Debezium snapshot override.');
  }

  return {
    name: parsed.name,
    config,
  };
}

async function waitForConnectReady(connectUrl) {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${connectUrl}/connectors`);
      if (res.ok) return;
    } catch {
      // retry until timeout
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new ConnectorFatalError('Debezium Connect did not become ready within timeout.');
}

async function waitForConnectorRunning(connectUrl, connectorName) {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${connectUrl}/connectors/${encodeURIComponent(connectorName)}/status`);
      if (res.ok) {
        const status = await res.json();
        const connectorState = status.connector?.state;
        const tasks = status.tasks ?? [];
        if (connectorState === 'FAILED') {
          throw new ConnectorFatalError('Debezium connector entered FAILED state.');
        }
        const failedTask = tasks.find((t) => t.state === 'FAILED');
        if (failedTask) {
          throw new ConnectorFatalError(
            `Connector task ${Number.isSafeInteger(failedTask.id) ? failedTask.id : '?'} entered FAILED state.`
          );
        }
        if (connectorState === 'RUNNING' && tasks.length > 0 && tasks.every((t) => t.state === 'RUNNING')) {
          return;
        }
      }
    } catch (err) {
      if (err instanceof ConnectorFatalError) {
        throw err;
      }
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new ConnectorFatalError('Debezium connector did not reach RUNNING task state in time.');
}

export async function registerConnectors(env = process.env) {
  const connectUrl = (env.DEBEZIUM_CONNECT_URL ?? 'http://debezium-connect:8083').replace(/\/+$/, '');
  const { name, config } = buildIdentityOutboxConnectorPayload(env);

  console.log('Waiting for Debezium Connect...');
  await waitForConnectReady(connectUrl);

  console.log('Registering the Identity outbox connector...');
  const putRes = await fetch(`${connectUrl}/connectors/${encodeURIComponent(name)}/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(config),
  });
  if (!putRes.ok) {
    throw new ConnectorFatalError(`Failed to register Debezium connector (HTTP ${putRes.status}).`);
  }

  await waitForConnectorRunning(connectUrl, name);
  console.log('Debezium connector and all tasks are RUNNING.');
}

const isEntrypoint =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  if (process.argv.includes('--print-config')) {
    try {
      const { name, config } = buildIdentityOutboxConnectorPayload();
      const diagnosticKeys = [
        'publication.name',
        'publication.autocreate.mode',
        'snapshot.mode',
        'snapshot.select.statement.overrides',
        'snapshot.select.statement.overrides.public.outbox_events',
        'transforms.outbox.route.topic.replacement',
      ];
      const diagnosticConfig = Object.fromEntries(diagnosticKeys.map((key) => [key, config[key]]));
      console.log(JSON.stringify({ name, config: diagnosticConfig }, null, 2));
    } catch {
      console.error('Unable to read the Debezium connector template.');
      process.exitCode = 1;
    }
  } else {
    registerConnectors().catch((err) => {
      console.error(err instanceof ConnectorFatalError ? err.message : 'Debezium connector bootstrap failed.');
      process.exitCode = 1;
    });
  }
}
