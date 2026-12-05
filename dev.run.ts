import { Config, Effect, Path } from 'effect'

import { devStack } from './src/dev.ts'
import type { DevStack } from './src/dev.ts'

const defaultPort = 18_241
const stack: DevStack = devStack(
  Effect.gen(function* () {
    const path = yield* Path.Path
    const root = import.meta.dirname
    const defaultState = path.join(root, 'tmp')
    const binaries = yield* Config.NonEmptyString('LAB_BIN_DIR').pipe(
      Config.withDefault(path.join(defaultState, 'bin')),
    )
    const stateDirectory = yield* Config.NonEmptyString('LAB_STATE_DIR').pipe(Config.withDefault(defaultState))
    const entry = yield* Config.NonEmptyString('LAB_DEV_ENTRY').pipe(
      Config.withDefault(path.join(root, 'examples/dev/worker.ts')),
    )
    const port = yield* Config.Port('LAB_DEV_PORT').pipe(Config.withDefault(defaultPort))
    return { entry: path.resolve(entry), port, stateDirectory, workerd: path.join(binaries, 'workerd') }
  }),
)

// oxlint-disable-next-line import/no-default-export -- Alchemy loads stack modules from their default exports.
export default stack
