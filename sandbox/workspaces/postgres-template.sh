#!/bin/bash
# Build a closed, portable PG16 template under an unprivileged user.
set -euo pipefail
export PATH=/usr/lib/postgresql/16/bin:/usr/bin:/bin
[[ "$(id -u)" != 0 && -d "$1" && ! -e "$1/pgdata" ]]
dir=$1
cd "$dir"
initdb -D pgdata -A trust --encoding=UTF8 --locale=C --no-instructions >/dev/null
pg_ctl -D pgdata -l "$dir/postgres.log" -w start -o "-h '' -k $dir -c wal_level=minimal -c max_wal_senders=0 -c max_wal_size=1GB"
trap 'pg_ctl -D pgdata -w stop -m fast >/dev/null' EXIT
export PGHOST=$dir PGDATABASE=postgres
createdb skinbase
if [[ "${2:-}" == --large-test ]]; then
  psql -X --set ON_ERROR_STOP=on <<'SQL'
BEGIN;
CREATE TABLE evidence (name text primary key, value text);
INSERT INTO evidence VALUES ('seed', 'clean');
CREATE TABLE load_sample (id bigint, payload text);
ALTER TABLE load_sample ALTER COLUMN payload SET STORAGE PLAIN;
INSERT INTO load_sample SELECT i,repeat('w',7000) FROM generate_series(1,12207032) AS i;
COMMIT;
SELECT pg_relation_size('load_sample') AS bytes;
SQL
fi
