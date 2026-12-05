import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { Config, Data, Effect, FileSystem, Path, String } from 'effect'
import { Digest } from 'effect/crypto'

class MissingDocsBuild extends Data.TaggedError('MissingDocsBuild')<{ directory: string }> {}

const arrayStart = 0
const fileConcurrency = 8
const entrypoint = 'index.js'
const digestString = Effect.fnUntraced(function* (text: string) {
  const digest = yield* Digest.Digest
  return yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(text))
})

const filesIn = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const names = yield* fs.readDirectory(directory, { recursive: true })
  const files = yield* Effect.filter(
    names,
    (name) => Effect.map(fs.stat(path.join(directory, name)), (info) => info.type === 'File'),
    { concurrency: fileConcurrency },
  )
  return files.toSorted()
})

const digestFiles = Effect.fnUntraced(function* (directory: string, names: string[]) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const digest = yield* Digest.Digest
  const fingerprint = Effect.fnUntraced(function* (name: string) {
    const input = yield* fs.readFile(path.join(directory, name))
    const hash = yield* digest.digestHex(Digest.sha256, input)
    return [name, hash]
  })
  const entries = yield* Effect.forEach(names, fingerprint, { concurrency: fileConcurrency })
  return yield* digestString(JSON.stringify(entries))
})

const stage = Effect.fnUntraced(function* (directory: string, names: string[], destination: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const copy = Effect.fnUntraced(function* (name: string) {
    const target = path.join(destination, name)
    yield* fs.makeDirectory(path.dirname(target), { recursive: true })
    yield* fs.copyFile(path.join(directory, name), target)
  })
  yield* Effect.forEach(names, copy, { concurrency: fileConcurrency, discard: true })
})

const readDirectives = Effect.fnUntraced(function* (assets: string, names: string[]) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const files = [
    ['_headers', 'headers'],
    ['_redirects', 'redirects'],
    ['.assetsignore', 'ignore'],
  ] as const
  const directives = yield* Effect.forEach(
    files.filter(([filename]) => names.includes(filename)),
    ([filename, key]) => Effect.map(fs.readFileString(path.join(assets, filename)), (text) => [key, text]),
  )
  return JSON.stringify(Object.fromEntries(directives))
})

interface ConfigInput {
  assetConfig: string
  assets: string
  modules: string
  names: string[]
}

const deploymentConfig = ({ assetConfig, assets, modules, names }: ConfigInput): string => {
  const quote = JSON.stringify
  const moduleList = names
    .map((name) => `(name = ${quote(name)}, esModule = embed ${quote(`${modules}/${name}`)}),`)
    .join('\n        ')
  return `using W = import "/workerd/workerd.capnp";
const deployment :W.Config = (
  services = [
    (name = "oxlint-docs", worker = (
      compatibilityDate = "2026-09-01", compatibilityFlags = ["nodejs_compat", "new_module_registry"],
      modules = [
        ${moduleList}
      ],
      bindings = [
        (name = "ALCHEMY_STACK_NAME", text = "oxlint-docs"),
        (name = "ALCHEMY_STAGE", text = "local-cluster"),
        (name = "ASSETS", service = (name = "oxlint-docs-assets", entrypoint = "AssetWorker")),
      ],
      cacheApiOutbound = "docs-cache",
    )),
    (name = "oxlint-docs-assets", assets = (
      path = ${quote(assets)},
      config = ${quote(assetConfig)},
      userWorker = "oxlint-docs",
    )),
  ],
);
`
}

const loadBuild = Effect.fnUntraced(function* (directory: string) {
  const path = yield* Path.Path
  const assets = path.resolve(directory, 'client')
  const workers = path.resolve(directory, 'rsc')
  const assetNames = yield* filesIn(assets)
  const esmNames = yield* Effect.map(filesIn(workers), (names) => names.filter((name) => /\.[cm]?js$/u.test(name)))
  const names = [entrypoint, ...esmNames.filter((name) => name !== entrypoint)]
  if (!esmNames.includes(entrypoint) || assetNames.length === arrayStart) {
    return yield* new MissingDocsBuild({ directory })
  }
  return { assets, workers, assetNames, names }
})

const build = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* Config.NonEmptyString('LAB_OXLINT_DOCS_DIST')
  const state = yield* Config.NonEmptyString('LAB_STATE_DIR').pipe(
    Config.withDefault(path.join(import.meta.dirname, 'tmp')),
  )
  const output = path.resolve(state, 'docs-payload')
  const { assets, workers, assetNames, names } = yield* loadBuild(directory)
  const assetDigest = yield* digestFiles(assets, assetNames)
  const moduleDigest = yield* digestFiles(workers, names)
  const stagedAssets = path.join(output, 'assets', assetDigest)
  const relativeModules = path.join('modules', moduleDigest)
  yield* stage(assets, assetNames, stagedAssets)
  yield* stage(workers, names, path.join(output, relativeModules))
  const assetConfig = yield* readDirectives(assets, assetNames)
  const config = deploymentConfig({ assets: stagedAssets, modules: relativeModules, names, assetConfig })
  const hash = yield* digestString(config)
  yield* fs.writeFileString(path.join(output, 'deployment.capnp'), config)
  yield* fs.writeFileString(path.join(output, 'digest'), String.concat(hash, '\n'))
  yield* Effect.logInfo(`Prepared ${names.length} Worker modules at ${output}`)
})

// oxlint-disable-next-line rules/no-effect-runtime-run -- This standalone payload tool owns the top-level Node runtime.
NodeRuntime.runMain(build.pipe(Effect.provide([NodeServices.layer, Digest.layerWebCrypto])))
