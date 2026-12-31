FROM node:24.22.1-slim

ARG GCSFUSE_VERSION=3.11.2

## Install system dependencies, `gcsfuse` in particular.
RUN set -e; \
    apt-get update -y && apt-get install -y \
    curl \
    gnupg2 \
    tini \
    lsof \
    openssl \
    lsb-release; \
    gcsFuseRepo=gcsfuse-`lsb_release -c -s`; \
    curl -fsSL https://packages.cloud.google.com/apt/doc/apt-key.gpg | \
    gpg --dearmor -o /usr/share/keyrings/gcsfuse.gpg; \
    echo "deb [signed-by=/usr/share/keyrings/gcsfuse.gpg] https://packages.cloud.google.com/apt $gcsFuseRepo main" | \
    tee /etc/apt/sources.list.d/gcsfuse.list; \
    apt-get update; \
    apt-get install -y "gcsfuse=${GCSFUSE_VERSION}" \
    && apt-get clean

ENV APP_DIR /app
ENV MNT_DIR /app/gcs
ENV HOST 0.0.0.0
ENV PORT 3000

RUN mkdir -p $APP_DIR

WORKDIR $APP_DIR

COPY . $APP_DIR

## Install application dependencies
RUN yarn install

## Apply local lilith-core modifications (for changes not yet published to npm)
RUN if [ -d "local-core-lib" ]; then \
      cp -r local-core-lib/* node_modules/@mirrormedia/lilith-core/lib/; \
    fi

RUN yarn postinstall

## Verify telemetry against the installed Apollo runtime before deployment
RUN node --test services/security-telemetry*.test.js services/data-service.test.js

## Build application bundles
RUN yarn build

RUN yarn cache clean

ENV NODE_ENV production

RUN chmod +x run.sh

EXPOSE 3000

ENTRYPOINT ["/usr/bin/tini", "--"]

CMD [ "/app/run.sh"]
