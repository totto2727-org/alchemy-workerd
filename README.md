# alchemy-workerd

`alchemy-workerd` provides two Alchemy stacks for self-hosted workerd.
`devStack` watches a Worker locally without a Cloudflare account.
`clusterStack` publishes a Cap'n Proto deployment to S3-compatible storage and starts or updates two local workerd nodes.
It is not an implementation of the Alchemy Cloudflare provider.

## Use the library

This package is private and is not published to npm.
The library uses ESM and requires Node.js 24 or later, Alchemy `2.0.0-beta.88`, and Effect `~4.2.0`.
In an Alchemy project that installs the library, use these exports in a stack module:

| Export                  | Purpose                                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `devStack(options)`     | Create an Alchemy dev stack for one Worker.                                                                        |
| `DevStackOptionsSchema` | Decode a dev configuration from unknown input.                                                                     |
| `DevStackOptions`       | Type for the Worker entry, port, state directory, and workerd executable.                                          |
| `clusterStack(options)` | Create a deployable stack for a two-node workerd cluster.                                                          |
| `ClusterStackOptions`   | Type for the storage directory, executable, server config, base port, deployment name, payload config, and digest. |
| `maxClusterBasePort`    | Highest base port that accommodates both nodes and all their sockets.                                              |

```ts
import { devStack } from 'alchemy-workerd'

export default devStack({
  entry: '/path/to/worker.ts',
  port: 18_241,
  stateDirectory: '/path/to/state',
  workerd: '/path/to/workerd',
})
```

For a cluster, pass absolute paths and a digest that changes whenever the payload changes.
The server config must declare the `base`, `smoke`, and `docs` sockets, and the `do-storage` and `docs-cache` services used by the stack.
Start the S3-compatible store and create its bucket before deployment.
Set `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_ENDPOINT_URL`, `AWS_REGION`, `WORKERD_CLUSTER_KEY`, and `WORKERD_CLUSTER_BUCKET` in the Alchemy process environment.

## Run the examples

Use the template toolchain and run `vp install --frozen-lockfile` from this checkout.
Run `bash install-binaries.sh` on macOS arm64 to install and verify [workerd `1.20261203.1`](https://github.com/cloudflare/workerd/releases/tag/v1.20261203.1) and [RustFS `1.0.7`](https://github.com/rustfs/rustfs/releases/tag/1.0.7).
On other platforms, install compatible executables named `workerd` and `rustfs` in `tmp/bin/` or point `LAB_BIN_DIR` at their directory.
The native integration tests currently target macOS arm64.

### Develop a Worker

```sh
bash run-alchemy.sh dev --no-input
```

Open <http://127.0.0.1:18241/> and edit `examples/dev/message.ts`.
Alchemy watches and rebuilds the source, then atomically replaces the local bundle after a successful build.
`workerd serve --watch` re-executes on a file change while keeping its process ID.
A failed build leaves the previous bundle in service.
Stop the session with Ctrl+C.
Use `LAB_DEV_ENTRY` and `LAB_DEV_PORT` to select an entry point and port.
Dev mode does not start RustFS or emulate Cloudflare resource bindings.

### Publish and roll out a Worker

Start RustFS in a separate terminal with `bash store.sh serve` and leave it running.

```sh
bash store.sh bucket
bash run-alchemy.sh deploy --stage lab --no-input --yes
curl --fail http://127.0.0.1:18231/ready
curl --fail http://127.0.0.1:18232/ready
curl --fail http://127.0.0.1:18211/my-counter
curl --fail http://127.0.0.1:18212/my-counter
```

Both counter endpoints address the same Durable Object.
Change `examples/smoke/revision.txt` and deploy again to roll out a new revision.
`workerd deploy` writes the deployment and catalog to RustFS, not to running workerd processes.
A node loads the catalog when it starts.
An unchanged revision does not restart the nodes.
After an update, the Alchemy stack restarts one node, waits for its `/ready` endpoint, and then restarts the next.
Until a node restarts, its requests continue to use the previous configuration, including requests that need a new isolate.
A successful readiness check does not guarantee zero downtime during a rollout.

The scripts put credentials, SQLite files, caches, state, and logs in `tmp/` by default.
Use `LAB_STATE_DIR`, `LAB_CLUSTER_BASE_PORT`, and `LAB_STORE_PORT` for separate runs.
Run one deploy or destroy at a time per state directory and port range.
If a node was stopped separately, use `--force` with the same deployment to reconcile the nodes.

Stop both workerd nodes with `bash run-alchemy.sh destroy --stage lab --no-input --yes`.
Then stop RustFS in its terminal.
Destroy leaves the bucket, deployment catalog, and local data intact.

### Deploy oxlint-docs

Build [oxlint-docs](https://github.com/totto2727-org/oxlint-docs) in its own checkout.
Set `LAB_OXLINT_DOCS_DIST` to the path of its `dist/` directory and start RustFS as above.
The packer creates versioned module and asset directories and generates a deployment config under the selected state directory.

```sh
LAB_OXLINT_DOCS_DIST=/path/to/oxlint-docs/dist node pack-docs.ts
payload=${LAB_STATE_DIR:-tmp}/docs-payload
LAB_DEPLOYMENT=oxlint-docs \
  LAB_CONFIG="$payload/deployment.capnp" \
  LAB_DIGEST="$(cat "$payload/digest")" \
  bash run-alchemy.sh deploy --stage lab --no-input --yes
```

Open the Japanese guide on [node A](http://127.0.0.1:18221/ja/guide/getting-started) or [node B](http://127.0.0.1:18222/ja/guide/getting-started).
The assets must be present on each host that serves this payload.

## Limits

RustFS provides object storage, not a shared block device.
Each workerd node uses its own local SQLite and cache directories.
This experiment tests two processes on one host, not multi-host recovery, zero-downtime rollout, or production availability.
Do not expose the unencrypted cluster peer ports outside a trusted network.
Projektor is not verified because the current `workerd deploy` Wrangler translator does not support its D1, KV, R2, scheduled triggers, and assets configuration.

See the [workerd cluster configuration](https://github.com/cloudflare/workerd/blob/v1.20261203.1/src/workerd/server/workerd.capnp) and [deployment implementation](https://github.com/cloudflare/workerd/blob/v1.20261203.1/src/workerd/server/cluster/deploy.rs).
[alchemy-celld](https://github.com/joelhooks/alchemy-celld) informed the separation of publication from process lifecycle.
This library does not run celld.

_This README follows the [share-artifact skill](https://raw.githubusercontent.com/totto2727-org/agent/refs/heads/main/plugins/totto2727-coding/skills/share-artifact/SKILL.md)._
