import { Config, ConfigProvider, Effect, FileSystem, Path, Schema, String } from 'effect'
import { Digest } from 'effect/crypto'

import { makeClusterStack, maxClusterBasePort } from './src/cluster.ts'
import type { ClusterStack } from './src/cluster.ts'

const defaultBasePort = 18_201
const tcpPort = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxClusterBasePort }))
const hexDigest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/iu))
const source = new URL('./', import.meta.url)

const loadSettings = Config.all({
  stateDirectory: Config.NonEmptyString('LAB_STATE_DIR').pipe(Config.withDefault('tmp')),
  binDirectory: Config.NonEmptyString('LAB_BIN_DIR').pipe(Config.withDefault('tmp/bin')),
  basePort: Config.schema(tcpPort, 'LAB_CLUSTER_BASE_PORT').pipe(Config.withDefault(defaultBasePort)),
  deploymentConfig: Config.String('LAB_CONFIG').pipe(Config.withDefault('')),
  name: Config.NonEmptyString('LAB_DEPLOYMENT').pipe(Config.withDefault('lab-counter')),
})

const settingsError = (cause: unknown): Config.ConfigError =>
  new Config.ConfigError(
    new ConfigProvider.SourceError({
      message: 'Could not resolve default workerd cluster inputs',
      cause,
    }),
  )

const smokeDigest = Effect.fnUntraced(function* (directory: string) {
  const files = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const digest = yield* Digest.Digest
  const [config, worker, revision] = yield* Effect.all(
    [
      files.readFile(path.join(directory, 'deployment.capnp')),
      files.readFile(path.join(directory, 'counter.js')),
      files.readFile(path.join(directory, 'revision.txt')),
    ],
    { concurrency: 'unbounded' },
  ).pipe(Effect.mapError(settingsError))
  return yield* digest.digestHex(Digest.sha256, Uint8Array.from([...config, ...worker, ...revision]))
})

const clusterOptions = Effect.gen(function* () {
  const path = yield* Path.Path
  const root = yield* path.fromFileUrl(source).pipe(Effect.mapError(settingsError))
  const settings = yield* loadSettings
  const stateDirectory = path.resolve(root, settings.stateDirectory)
  const workerd = path.resolve(root, settings.binDirectory, 'workerd')
  const smoke = path.join(root, 'examples/smoke')
  const usesSample = String.isEmpty(settings.deploymentConfig)
  const deploymentConfig = usesSample ? path.join(smoke, 'deployment.capnp') : path.resolve(settings.deploymentConfig)
  const digest = yield* usesSample ? smokeDigest(smoke) : Config.schema(hexDigest, 'LAB_DIGEST')
  return {
    stateDirectory,
    workerd,
    config: path.join(root, 'src/cluster.capnp'),
    basePort: settings.basePort,
    name: settings.name,
    deploymentConfig,
    digest,
  }
})

const stack: ClusterStack = makeClusterStack(clusterOptions)

// oxlint-disable-next-line import/no-default-export -- Alchemy's stack loader reads this default export.
export default stack
