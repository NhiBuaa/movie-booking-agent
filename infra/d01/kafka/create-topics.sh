#!/bin/sh
set -eu

BOOTSTRAP="${KAFKA_BOOTSTRAP_SERVERS:-d01-kafka:9092}"
PREFIX="${KAFKA_TOPIC_PREFIX:-d01}"

create_topic() {
  TOPIC="$1"
  /opt/kafka/bin/kafka-topics.sh \
    --bootstrap-server "$BOOTSTRAP" \
    --create \
    --if-not-exists \
    --topic "$TOPIC" \
    --partitions 3 \
    --replication-factor 1
}

create_topic "${PREFIX}.catalog.publication.v1"
create_topic "${PREFIX}.catalog.publication.dlq.v1"
create_topic "${PREFIX}.identity.account.events.v1"
create_topic "${PREFIX}.identity.account.events.dlq.v1"
echo "D-01 Kafka topics initialized for prefix=${PREFIX}"
