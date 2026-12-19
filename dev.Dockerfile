FROM eclipse-temurin:17-jdk-jammy AS tlc-runtime

RUN jlink --add-modules java.naming,java.prefs,java.rmi,jdk.jfr,jdk.management,jdk.unsupported \
    --compress=2 --strip-debug --no-man-pages --no-header-files --output /opt/jre

FROM node:22-bookworm-slim AS node
FROM debian:bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git procps python3 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -m -U -s /bin/bash node

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

COPY --from=tlc-runtime /opt/jre /opt/jre
ENV PATH="/opt/jre/bin:${PATH}"
COPY --from=denoland/deno:2.7.6 /usr/bin/deno /usr/local/bin/deno
ADD --checksum=sha256:936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88 --chmod=644 \
    https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar /opt/tla2tools.jar

USER node
RUN --mount=type=bind,source=main.ts,target=/tmp/app/main.ts \
    --mount=type=bind,source=src,target=/tmp/app/src \
    --mount=type=bind,source=deno.lock,target=/tmp/app/deno.lock \
    cd /tmp/app && deno cache --frozen --lock=deno.lock main.ts

COPY --chown=node:node . /workspace/
WORKDIR /workspace
RUN git init -q -b main

CMD ["npm", "test"]
