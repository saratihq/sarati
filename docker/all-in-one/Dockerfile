# syntax=docker/dockerfile:1
# The whole product in one container: `docker run -p 8080:8080 sarati/sarati`.
#
# Assembled FROM the per-service images rather than rebuilt, so what runs here is byte-identical to
# what the release already verified — there is no second build to drift.
ARG VERSION=latest
ARG REGISTRY=ghcr.io/saratihq
FROM ${REGISTRY}/sarati-service:${VERSION} AS service
FROM ${REGISTRY}/sarati-agent:${VERSION} AS agent
FROM ${REGISTRY}/sarati-client:${VERSION} AS client

# The minor is pinned: installs hold a PostgreSQL 16 cluster in /data, and Alpine 3.25 ships no postgresql16.
FROM node:24-alpine3.24
# No global PORT: each service sets its own in supervisord, exactly as its own image does.
# Setting one here leaked 8001 into the agent and the two fought over the port.
# ENV does not carry over from the images above, so production mode is switched on here again.
# The bundled Caddy is the one proxy hop in front of the service, and the only one it trusts.
ENV NODE_ENV=production \
    ENVIRONMENT=production \
    TRUST_PROXY_HOPS=1 \
    PGDATA=/data/postgres \
    SARATI_SERVICE_DIR=/opt/sarati/service \
    PATH=/usr/libexec/postgresql16:$PATH

# What a backup says it was made by; SARATI_VERSION itself is taken by the tag in an operator's .env.
ARG VERSION
ENV SARATI_IMAGE_VERSION=$VERSION

# Real Postgres, not an embedded stand-in: the engine runs two processes against one database and
# needs pg-boss and DBOS, none of which survive a single-connection database.
# -contrib carries uuid-ossp, which the schema creates; without it every boot dies on migrate.
RUN apk add --no-cache postgresql16 postgresql16-contrib postgresql16-client caddy supervisor tini su-exec \
 && mkdir -p /run/postgresql /data \
 && chown postgres:postgres /run/postgresql \
 && addgroup -S backup && adduser -S -D -H -h /tmp -G backup backup

COPY --from=service /app /opt/sarati/service
COPY --from=agent /app /opt/sarati/agent
COPY --from=client /app /opt/sarati/client
COPY --from=service /usr/local/bin/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY --from=service /usr/local/bin/sarati-set-password /usr/local/bin/sarati-set-password
COPY --from=service /usr/local/bin/sarati-legacy-report /usr/local/bin/sarati-legacy-report
COPY --from=service /usr/local/bin/sarati-failure-report /usr/local/bin/sarati-failure-report
COPY --from=service /usr/local/bin/sarati-link-sso /usr/local/bin/sarati-link-sso
COPY --from=service /usr/local/bin/sarati-delete-account /usr/local/bin/sarati-delete-account
COPY --from=service /usr/local/bin/sarati-test-mail /usr/local/bin/sarati-test-mail
COPY --from=service /usr/local/bin/sarati-sign-out /usr/local/bin/sarati-sign-out
COPY --from=service /usr/local/bin/sarati-reset-two-step /usr/local/bin/sarati-reset-two-step

COPY --from=ghcr.io/restic/restic:0.20.0@sha256:ccb3af1abb107769156f339823d746722eba67bed2d0590a775a566ae7fc2454 /usr/bin/restic /usr/local/bin/restic
COPY docker/all-in-one/restic-LICENSE /usr/local/share/licenses/restic/LICENSE
COPY docker/all-in-one/sarati-check-backup /usr/local/bin/sarati-check-backup
COPY docker/all-in-one/backup.sh /usr/local/lib/sarati/backup.sh
COPY docker/all-in-one/backup-settings.sh /usr/local/lib/sarati/backup-settings.sh
COPY docker/all-in-one/restore.sh /usr/local/lib/sarati/restore.sh

COPY docker/all-in-one/Caddyfile /etc/caddy/Caddyfile
COPY docker/all-in-one/supervisord.conf /etc/supervisord.conf
COPY docker/all-in-one/boot.sh /usr/local/bin/boot.sh
COPY docker/all-in-one/runtime-env.sh /usr/local/lib/sarati/runtime-env.sh
COPY docker/all-in-one/client-ip.sh /usr/local/lib/sarati/client-ip.sh
RUN chmod +x /usr/local/bin/boot.sh /usr/local/bin/entrypoint.sh /usr/local/bin/sarati-set-password /usr/local/bin/sarati-legacy-report /usr/local/bin/sarati-failure-report /usr/local/bin/sarati-link-sso /usr/local/bin/sarati-delete-account /usr/local/bin/sarati-test-mail /usr/local/bin/sarati-sign-out /usr/local/bin/sarati-reset-two-step /usr/local/bin/sarati-check-backup /usr/local/lib/sarati/backup.sh

# Everything that must outlive the container: the database, and the keys that decrypt credentials.
VOLUME /data
EXPOSE 8080

# The proxy is the product's only door, so its readiness is the container's.
HEALTHCHECK --interval=10s --timeout=5s --start-period=90s --retries=6 \
  CMD node -e "fetch('http://127.0.0.1:8080/api/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/boot.sh"]
