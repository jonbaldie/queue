# Queue server

Fast, portable queue server written in Typescript and built with Deno.

[![CI](https://github.com/jonbaldie/queue/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/jonbaldie/queue/actions/workflows/ci.yml)

## Introduction

This is a fast and easy-to-use FIFO queue server which can run on any platform, and using it is as simple as using two HTTP endpoints.

You can separate your payloads into as many different queues as you like, so your application can use this to enqueue different types of payloads and keep them separated.

It is ideal as a simple, fast work queue, for dispatching time-consuming tasks that your application can run asynchronously. But it is just as useful as a message broker.

## How to install

> **Warning:** Do not use the `jonbaldie/queue` image on Docker Hub or the
> executables this README used to link to. They date from August 2022 and ignore
> `QUEUE_API_TOKEN`, so anyone who can reach the port can use the server. If you
> run one, replace it with a build from this repository. See
> [#228](https://github.com/jonbaldie/queue/issues/228).

Build the server from source. The `QUEUE_API_TOKEN` environment variable is
required, so replace the placeholder with a strong secret.

With Docker:

```
git clone https://github.com/jonbaldie/queue.git
cd queue
docker build -t queue-server .
docker run -d \
  -e QUEUE_API_TOKEN=replace-with-a-secret-token \
  -e HOST=0.0.0.0 \
  -e PORT=1991 \
  -p 1991:1991 \
  queue-server
```

It will then be available at http://127.0.0.1:1991. Use the same token in
the `Authorization` header when making requests.

To run it without Docker, [build the executable](#building-from-source) and
start it:

```
QUEUE_API_TOKEN=replace-with-a-secret-token ./queue
```

The executable listens on http://127.0.0.1:3000 by default. Set `HOST` and
`PORT` to change the address.

## Building from source

With Docker and internet access, [run the tests and server in the development image](DEVELOPMENT.md).

With Deno 2.7.6, build using the locked production compile operation:

```sh
deno run --frozen --allow-run scripts/compile.ts
# Optional isolated output path:
deno run --frozen --allow-run scripts/compile.ts /tmp/queue-test
```

Docker, CI, and the compiled-binary regression use this same operation.
`scripts/compile.ts` owns the permissions; environment names are shared with
runtime discovery in `src/config.ts`. Write and network permissions intentionally
remain unrestricted to support runtime-selected persistence directories and
HOST/PORT. Run `deno test --frozen --allow-read --allow-write --allow-net --allow-env --allow-run tests/compiled_binary_test.ts`
to verify startup and persistence across a restart with the shipped permissions.

## Usage

Once started, you interact with the server using HTTP requests.

To queue up your first payload, send a post request to `/enqueue/:queue` with the payload in your request's JSON body

```
curl -X POST -H "Authorization: Bearer replace-with-a-secret-token" -H "Content-Type: application/json" -d '{"payload": "bar"}' http://127.0.0.1:1991/enqueue/foo
```

The server has also just created the `foo` queue for you, if it didn't already exist, making the interface easier.

You're best setting up a publisher script in your application to write payloads using the enqueue endpoint, and then subscriber scripts in your application can read those payloads using the dequeue endpoint.

To get the next payload from the `foo` queue, send a get request to `/dequeue/:queue`

```
curl -X GET -H "Authorization: Bearer replace-with-a-secret-token" http://127.0.0.1:1991/dequeue/foo
```

This returns the oldest added payload on queue `foo` as JSON and removes it, guaranteeing both the order and that each payload will only be read once. Strings, numbers, booleans, arrays, and objects all use `application/json` so a string `"0"` is distinct from the number `0`. Numeric values that JavaScript cannot represent without loss and request bodies that are not well-formed UTF-8 are rejected with a `400` response.
JSON request bodies nested more than 3,000 container levels are also rejected with a `400` response.

That's all you need to get started! 😎

## Production quality gate

The production TypeScript quality gate uses messcript at the pinned commit
`4fe47bd0f15675206aedd0f22ae5eff7aeb01707`. The Node wrapper checks out that
revision into the ignored `node_modules/.cache/queue-messcript` directory,
installs its locked dependencies, builds it, and then runs the CLI. It does not
affect the Deno service or its dependencies.

Run a named production unit with Node 20.11 or newer:

```
npm run quality:unit -- configuration
```

The available units are `configuration`, `router`, `middleware`,
`rate-limiter`, `queue-manager`, `persist-engine`, `http-handler`, and
`entrypoint`. Run the complete production gate with:

```
npm run quality:production
```

Both commands use messcript's recommended `typescript` policy, including its
default `CyclomaticComplexity` and `NPathComplexity` rules and thresholds. The
aggregate scope is explicit: it includes only the eight production units above
and excludes tests, mutation infrastructure, documentation, CI configuration,
generated output, and development tooling. Findings and processing errors
retain messcript's normal non-zero exit status.

## Local mutation testing

Run only one mutation engine at a time on a shared development host. Mutasaurus
defaults to one worker for local runs. On macOS and Linux, its Python 3 launcher
gives each test a separate process group so a timeout or an interrupted run
also stops the queue servers started by that test. Run Stryker with worker
concurrency one:

```
deno run --allow-all --node-modules-dir=auto mutation/mutasaurus_ci.ts
deno run --allow-all --node-modules-dir=auto mutation/stryker_ci.ts --concurrency 1
```

To get the number of payloads pending on a queue, send a get request to `/length/:queue`

```
curl -X GET -H "Authorization: Bearer replace-with-a-secret-token" http://127.0.0.1:1991/length/foo
```

## Demo

![h11pcanjwrm8khsyu4w4](https://github.com/jonbaldie/queue/assets/8376953/c9271432-e739-4dfe-8d39-269fa593297a)

## FIFO

This is a FIFO ("First-in, First-out") queue server, meaning that the oldest payload is processed first.

The dequeue endpoint will always send you the earliest pending payload that you've enqueued onto that queue.

Every payload is also guaranteed to only be read once using the dequeue endpoint, meaning it is ideal for use as a worker queue server.

## Persistency

Persistency is opt-in. That means that by default this server will not remember your queue jobs if you turn it off.

To get persistency, simply add the `--persist` option when starting up the server, and it will write changes to a binary log file:

```
docker run -d -e QUEUE_API_TOKEN=replace-with-a-secret-token -e PORT=1991 -e HOST=0.0.0.0 -e PERSIST=/data/ -p 1991:1991 queue-server /usr/bin/queue --persist
```

If the server sees that the `persist.dat` file exists on startup, it will replay the binary log and then rewrite the file as a snapshot of remaining items. The snapshot is written to a temporary file in the same directory and renamed over `persist.dat`, so a crash during the rewrite cannot destroy the log. Mount the `PERSIST` *directory* as a volume, not `persist.dat` itself — a bind-mounted file cannot be replaced by rename.

The Docker image runs as the non-root `deno` user and ships a `/data` directory owned by that user, declared as a volume and used as the default `PERSIST` path. Mount a named volume there to keep your binary log across container recreation, e.g. `-v queue-data:/data`. If you point `PERSIST` somewhere else, that directory must be writable by the `deno` user (uid 1993).

Only one server can use a `PERSIST` directory at a time. While it runs, the server holds an exclusive lock on `persist.lock` in that directory; a second server pointed at the same directory exits with status 1 and an "already in use" message instead of serving the same items twice. The lock is released when the owning process exits, even if it is killed, so to replace a server stop the old one before starting the new one.

It should go without saying, but try not to edit `persist.dat`, because it might result in weird behaviour.

Known persistence issues found during exploratory testing are recorded in [docs/exploratory-testing](docs/exploratory-testing/README.md).
