#!/usr/bin/env bash
# Starts Postgres for a CI job without making the job wait for it.
#
#   scripts/ci-postgres.sh start   pull and start the container in the background
#   scripts/ci-postgres.sh wait    return once it accepts connections, or fail with its log
#
# A `services:` container holds up the first step until its health check passes, about 25 s
# here. This way the pull and startup overlap with the install and the build.
#
# Env:
#   POSTGRES_IMAGE     image to run (required)
#   POSTGRES_NAME      container name (default: ci-postgres)
#   POSTGRES_PORT      host port (default: 5432)
#   POSTGRES_RUN_ARGS  extra `docker run` arguments, split on spaces
set -euo pipefail

: "${POSTGRES_IMAGE:?set POSTGRES_IMAGE}"
name="${POSTGRES_NAME:-ci-postgres}"
log="${RUNNER_TEMP:-/tmp}/$name.log"
failed="$log.failed"

case "${1:-}" in
  start)
    # The data is thrown away with the job, so it lives in memory and skips fsync.
    # shellcheck disable=SC2086 # POSTGRES_RUN_ARGS is a list
    (
      docker run --detach --name "$name" --publish "127.0.0.1:${POSTGRES_PORT:-5432}:5432" \
        --env POSTGRES_USER=postgres --env POSTGRES_PASSWORD=postgres --env POSTGRES_DB=postgres \
        --tmpfs /var/lib/postgresql/data ${POSTGRES_RUN_ARGS:-} \
        "$POSTGRES_IMAGE" -c fsync=off || touch "$failed"
    ) >"$log" 2>&1 </dev/null &
    ;;
  wait)
    # Over TCP: the image first runs a temporary server that listens only on the Unix
    # socket, and pg_isready without -h would report that one as ready.
    while [ "$SECONDS" -lt 120 ]; do
      if docker exec "$name" pg_isready --quiet -h 127.0.0.1 -U postgres 2>/dev/null; then exit 0; fi
      # Stop early when `docker run` failed or the container has exited.
      if [ -e "$failed" ] || [ "$(docker inspect -f '{{.State.Status}}' "$name" 2>/dev/null)" = exited ]; then break; fi
      sleep 0.25
    done
    echo "::error::Postgres failed to start, or did not accept connections within 120 seconds"
    cat "$log"
    docker logs "$name" || true
    exit 1
    ;;
  *)
    echo "usage: $0 start|wait" >&2
    exit 2
    ;;
esac
