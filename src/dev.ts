import { AlchemyContext, inMemoryState, Resource, Stack } from 'alchemy'
import type { Output } from 'alchemy'
import * as Bundle from 'alchemy/Bundle'
import * as Provider from 'alchemy/Provider'
import type { ConfiguredStack } from 'alchemy/Stack'
import { Data, Deferred, Effect, FileSystem, Match, Path, Predicate, Schema, Stream } from 'effect'
import type { Config, PlatformError } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

export const DevStackOptionsSchema = Schema.Struct({
  entry: Schema.NonEmptyString,
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
  stateDirectory: Schema.NonEmptyString,
  workerd: Schema.NonEmptyString,
})

export type DevStackOptions = typeof DevStackOptionsSchema.Type

const DevEndpointSchema = Schema.Struct({ url: Schema.NonEmptyString })

type DevEndpoint = typeof DevEndpointSchema.Type

type DevResources = Resource<'Workerd.Dev', DevStackOptions, DevEndpoint>
interface DevStackOutput {
  url: Output<string, never>
}
type DevStackServices = AlchemyContext | Path.Path | Provider.Provider<DevResources>
export type DevStack = ConfiguredStack<DevStackOutput, NoInfer<DevStackServices>>

class DevModeRequired extends Data.TaggedError('DevModeRequired')<{ message: string }> {}

const DevWorker = Resource<DevResources>('Workerd.Dev')

const devConfig = `using W = import "/workerd/workerd.capnp";
const config :W.Config = (
  services = [(name = "app", worker = (
    compatibilityDate = "2026-12-01",
    modules = [(name = "bundle.js", esModule = embed "bundle.js")],
  ))],
  sockets = [(name = "http", service = "app")],
);
`

const watchBundle = Effect.fnUntraced(function* (entry: string, bundle: string) {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const ready = yield* Deferred.make<undefined, PlatformError.PlatformError>()
  const draft = `${bundle}.tmp`
  const update = Effect.fnUntraced(function* (content: string | Uint8Array) {
    yield* (Predicate.isString(content) ? fs.writeFileString(draft, content) : fs.writeFile(draft, content)).pipe(
      Effect.andThen(fs.rename(draft, bundle)),
      Effect.andThen(Deferred.succeed(ready, undefined)),
    )
  })
  const consume = Match.type<Bundle.BundleWatchEvent>().pipe(
    Match.tag('Start', () => Effect.void),
    Match.tag('Error', (event) => Effect.logError(event.error.message)),
    Match.tag('Success', (event) => update(event.output.files[0].content)),
    Match.exhaustive,
  )

  yield* Bundle.watch(
    { cwd: path.dirname(entry), input: entry, platform: 'neutral', external: [/^cloudflare:/u, /^node:/u] },
    { codeSplitting: false, format: 'es' },
  ).pipe(
    Stream.runForEach(consume),
    Effect.tapError((error) => Deferred.fail(ready, error).pipe(Effect.andThen(Effect.logError(error)))),
    Effect.forkScoped,
  )
  yield* Deferred.await(ready)
})

const startDev = Effect.fnUntraced(function* (options: DevStackOptions) {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const sessions = path.join(options.stateDirectory, 'dev')
  yield* fs.makeDirectory(sessions, { recursive: true })
  const directory = yield* fs.makeTempDirectoryScoped({ directory: sessions, prefix: 'session-' })
  const config = path.join(directory, 'dev.capnp')
  yield* fs.writeFileString(config, devConfig)
  yield* watchBundle(options.entry, path.join(directory, 'bundle.js'))
  const address = `127.0.0.1:${options.port}`
  const command = ChildProcess.make(options.workerd, ['serve', '--watch', `--socket-addr=http=${address}`, config], {
    stdin: 'ignore',
    stdout: 'inherit',
    stderr: 'inherit',
    detached: false,
  })
  const child = yield* spawner.spawn(command)
  yield* child.exitStatus.pipe(
    Effect.flatMap((status) => Effect.logError('workerd dev exited', status)),
    Effect.forkScoped,
  )
  return { url: `http://${address}` }
})

const devProvider = Provider.succeed(DevWorker, {
  reconcile: ({ news }) => startDev(news),
  delete: () => Effect.void,
})

export const devStack = (
  options: DevStackOptions | Effect.Effect<DevStackOptions, Config.ConfigError, Path.Path>,
): DevStack =>
  Stack(
    'workerd-dev',
    { providers: devProvider, state: inMemoryState() },
    Effect.gen(function* () {
      if (!(yield* AlchemyContext).dev) {
        return yield* Effect.die(new DevModeRequired({ message: 'Start this stack with alchemy dev.' }))
      }
      const worker = yield* DevWorker('Worker', Effect.isEffect(options) ? yield* options : options)
      return { url: worker.url }
    }),
  )
