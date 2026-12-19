# Develop Queue in Docker

From the repository root, build the development image and run the test suite.

```sh
docker build -f dev.Dockerfile -t queue-dev .
docker run --rm queue-dev
```

You need Docker with BuildKit and internet access. The build caches the
server's Deno dependencies so `npm start` can run offline. `npm test`,
`npm run build`, and `npm run quality:production` still need internet access.

The image includes Deno 2.7.6, Python 3, Git, and Node.js 22 with npm and npx.
It omits Yarn and the Node.js build headers. A cold build downloads a JDK to
create a custom Java 17 runtime for both TLC model checks. The JDK stays in
the build stage.

The default command runs `npm test`. It uses the CI test runner to install
Stryker, test the Python selector, and run the Deno suite. The production
Docker persistence test needs a Docker daemon and skips inside the sandbox.
To run that test on a host with Deno 2.7.6 and Docker, use
`deno test --frozen --allow-all tests/docker_persist_test.ts`.

## Run the server

Export `QUEUE_API_TOKEN` in your shell. Start the server from source.

```sh
docker run --rm -e QUEUE_API_TOKEN -e HOST=0.0.0.0 -e PORT=1991 \
  -p 127.0.0.1:1991:1991 queue-dev npm start
```

In another shell with the same token, check the length of an empty queue.
The response should be `0`.

```sh
curl -fsS -H "Authorization: Bearer $QUEUE_API_TOKEN" http://127.0.0.1:1991/length/foo
```

## Work inside the image

Run `docker run --rm -it queue-dev bash` for a writable shell in `/workspace`. The image
contains a snapshot of the source and an empty Git repository for mutation
testing. It has no host mounts or Git history. Rebuild after local edits.
Changes inside the container disappear when it exits.

Run these commands in the shell to check types, compile the executable,
and run the production quality gate.

```sh
deno lint --rules-exclude=no-import-prefix main.ts src scripts/compile.ts
deno check --frozen --node-modules-dir=auto main.ts scripts/compile.ts mutation/*.ts tests/fixtures/*.ts
deno test --frozen --no-run
npm run build
npm run quality:production
```

The build writes `./queue`. To run the model checks, follow the
[persistence](.agents/skills/persist-directory-exclusivity/SKILL.md) and
[rate limit](.agents/skills/rate-limit-window/SKILL.md) guides in the same shell.
