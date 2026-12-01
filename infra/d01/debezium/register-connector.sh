#!/bin/sh
set -eu

CONNECT_URL="${DEBEZIUM_CONNECT_URL:-http://d01-debezium:8083}"
TOPIC_PREFIX="${KAFKA_TOPIC_PREFIX:-d01}"
PG_HOST="${CATALOG_PG_HOST:-d01-postgres}"
PG_PORT="${CATALOG_PG_PORT:-5432}"
PG_DB="${CATALOG_PG_DB:-catalog_dev}"
PG_USER="${DEBEZIUM_PG_USER:-debezium_cdc}"
PG_PASS="${DEBEZIUM_PG_PASSWORD:-debezium_cdc_local_pass}"

i=0
while [ "$i" -lt 60 ]; do
  if node -e "fetch('${CONNECT_URL}/connectors').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" 2>/dev/null; then
    break
  fi
  i=$((i + 1))
  sleep 2
done

PAYLOAD=$(cat <<EOF
{
  "name": "d01-catalog-outbox-connector",
  "config": {
    "connector.class": "io.debezium.connector.postgresql.PostgresConnector",
    "database.hostname": "${PG_HOST}",
    "database.port": "${PG_PORT}",
    "database.user": "${PG_USER}",
    "database.password": "${PG_PASS}",
    "database.dbname": "${PG_DB}",
    "topic.prefix": "${TOPIC_PREFIX}",
    "plugin.name": "pgoutput",
    "slot.name": "d01_catalog_outbox_slot",
    "publication.name": "d01_catalog_outbox_pub",
    "publication.autocreate.mode": "filtered",
    "table.include.list": "public.outbox_events",
    "transforms": "outbox",
    "transforms.outbox.type": "io.debezium.transforms.outbox.EventRouter",
    "transforms.outbox.table.field.event.id": "event_id",
    "transforms.outbox.table.field.event.key": "aggregate_id",
    "transforms.outbox.table.field.event.type": "event_type",
    "transforms.outbox.table.field.event.payload": "payload_json",
    "transforms.outbox.route.topic.replacement": "${TOPIC_PREFIX}.catalog.publication.v1",
    "tombstones.on.delete": "false"
  }
}
EOF
)

node -e "
const payload = JSON.parse(process.argv[1]);
fetch('${CONNECT_URL}/connectors/d01-catalog-outbox-connector/config', {
  method: 'PUT',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(payload.config)
}).then(async r => {
  const txt = await r.text();
  if (!r.ok) {
    console.error('Failed registering connector', r.status, txt);
    process.exit(1);
  }
  console.log('Connector registered:', txt);
}).catch(err => {
  console.error(err);
  process.exit(1);
});
" "$PAYLOAD"
