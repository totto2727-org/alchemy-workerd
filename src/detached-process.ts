import { Data, Effect, FileSystem, Option, Path, Predicate, Schedule, Schema, Stream, String } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { ChildProcess } from 'effect/process'

export interface DetachedProcessSpec {
  executable: string
  args: string[]
  logFile: string
  pidFile: string
}

const firstUserPid = 2
const successExitCode = 0
const noMatchingProcessExitCode = 1
const inspectTimeout = '3 seconds'
const startupTimeout = '5 seconds'
const shutdownTimeout = '10 seconds'
const startupPoll = Schedule.spaced('100 millis')
const processStatus = /^\s*(?<state>\S+)\s+(?<started>\w+\s+\w+\s+\d+\s+\d+:\d+:\d+\s+\d+)\s+(?<command>.+)$/u
const numericPid = Schema.Int.check(Schema.isGreaterThanOrEqualTo(firstUserPid))
const identityJson = Schema.fromJsonString(
  Schema.Struct({
    pid: numericPid,
    started: Schema.NonEmptyString,
  }),
)
const decodeIdentity = Schema.decodeEffect(identityJson)
const encodeIdentity = Schema.encodeEffect(identityJson)
type ProcessIdentity = typeof identityJson.Type

class DetachedProcessError extends Data.TaggedError('DetachedProcessError')<{
  message: string
  cause: unknown
}> {}

const processError = (message: string, cause?: unknown): DetachedProcessError =>
  new DetachedProcessError({
    message,
    cause,
  })

export const commandSucceeded = (status: ChildProcessSpawner.ExitStatus): boolean =>
  Predicate.isTagged(status, 'Exited') && status.code === successExitCode

export const runCommand = Effect.fnUntraced(function* (command: ChildProcess.Command) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* command
      return yield* Effect.all(
        {
          status: child.exitStatus,
          stdout: child.stdout.pipe(Stream.decodeText(), Stream.mkString),
          stderr: child.stderr.pipe(Stream.decodeText(), Stream.mkString),
        },
        { concurrency: 'unbounded' },
      )
    }),
  )
})

const inspect = Effect.fnUntraced(function* (pid: number) {
  const command = ChildProcess.make(
    '/bin/ps',
    ['-ww', '-p', `${pid}`, '-o', 'state=', '-o', 'lstart=', '-o', 'command='],
    {
      env: { LC_ALL: 'C' },
      stdin: 'ignore',
    },
  )
  const result = yield* runCommand(command).pipe(
    Effect.mapError((cause) => processError(`Could not inspect PID ${pid}`, cause)),
    Effect.timeoutOrElse({
      duration: inspectTimeout,
      orElse: () => Effect.fail(processError(`Timed out inspecting PID ${pid}`)),
    }),
  )
  if (
    Predicate.isTagged(result.status, 'Exited') &&
    result.status.code === noMatchingProcessExitCode &&
    String.isEmpty(result.stdout.trim()) &&
    String.isEmpty(result.stderr.trim())
  ) {
    return Option.none()
  }
  const record = processStatus.exec(result.stdout.trim())?.groups
  const { state, started, command: argv } = record ?? {}
  if (
    !commandSucceeded(result.status) ||
    Predicate.isNullish(state) ||
    Predicate.isNullish(started) ||
    Predicate.isNullish(argv)
  ) {
    return yield* processError(`Could not identify PID ${pid}`, result.stderr.trim())
  }
  return state.startsWith('Z') ? Option.none() : Option.some({ started, argv })
})

const expectedCommand = ({ executable, args }: DetachedProcessSpec): string => `${executable} ${args.join(' ')}`

const readIdentity = Effect.fnUntraced(function* (pidFile: string) {
  const files = yield* FileSystem.FileSystem
  const contents = yield* files.readFileString(pidFile).pipe(
    Effect.map(Option.some),
    Effect.catchIf(
      (error) => Predicate.isTagged(error.reason, 'NotFound'),
      () => Effect.succeed(Option.none()),
    ),
    Effect.mapError((cause) => processError(`Could not read ${pidFile}`, cause)),
  )
  return yield* Option.match(contents, {
    onNone: () => Effect.succeed(Option.none()),
    onSome: (text) =>
      decodeIdentity(text).pipe(
        Effect.map(Option.some),
        Effect.mapError((cause) => processError(`Invalid process identity in ${pidFile}`, cause)),
      ),
  })
})

export const findDetachedProcess = Effect.fnUntraced(function* (spec: DetachedProcessSpec) {
  const previous = yield* readIdentity(spec.pidFile)
  if (Option.isNone(previous)) {
    return previous
  }
  const identity = previous.value
  const running = yield* inspect(identity.pid)
  if (Option.isNone(running)) {
    return Option.none()
  }
  if (running.value.started !== identity.started || running.value.argv !== expectedCommand(spec)) {
    return yield* processError(`PID ${identity.pid} does not belong to ${spec.pidFile}`)
  }
  return previous
})

const saveIdentity = Effect.fnUntraced(function* (pidFile: string, identity: ProcessIdentity) {
  const files = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const contents = yield* encodeIdentity(identity)
  const temporary = yield* files.makeTempFileScoped({ directory: path.dirname(pidFile), prefix: '.pid-' })
  yield* files.writeFileString(temporary, `${contents}\n`, { mode: 0o600 })
  yield* files.rename(temporary, pidFile)
})

const waitForExec = Effect.fnUntraced(function* (spec: DetachedProcessSpec, pid: number) {
  const program = inspect(pid).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(processError(`PID ${pid} exited before starting workerd. See ${spec.logFile}`)),
        onSome: ({ started, argv }) =>
          Effect.succeed(argv === expectedCommand(spec) ? Option.some({ pid, started }) : Option.none()),
      }),
    ),
  )
  const result = yield* program.pipe(
    Effect.repeat({ while: Option.isNone, schedule: startupPoll }),
    Effect.timeoutOrElse({
      duration: startupTimeout,
      orElse: () => Effect.fail(processError(`Could not identify new workerd process. See ${spec.logFile}`)),
    }),
  )
  return yield* Option.match(result, {
    onNone: () => Effect.fail(processError(`Could not identify new workerd process. See ${spec.logFile}`)),
    onSome: Effect.succeed,
  })
})

export const startDetachedProcess = Effect.fnUntraced(function* <E, R>(
  spec: DetachedProcessSpec,
  env: NonNullable<ChildProcess.CommandOptions['env']>,
  waitForReady: (running: Effect.Effect<boolean, DetachedProcessError>) => Effect.Effect<void, E, R>,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const launch = ChildProcess.make(
        '/bin/sh',
        ['-c', 'log=$1; shift; exec "$@" >>"$log" 2>&1', 'workerd-launch', spec.logFile, spec.executable, ...spec.args],
        {
          env,
          detached: true,
          stdin: 'ignore',
          stdout: 'ignore',
          stderr: 'ignore',
        },
      )
      const child = yield* launch.pipe(
        Effect.mapError((cause) => processError(`Could not start workerd. See ${spec.logFile}`, cause)),
      )
      const identity = yield* waitForExec(spec, child.pid)
      yield* waitForReady(
        child.isRunning.pipe(Effect.mapError((cause) => processError(`Could not check PID ${child.pid}`, cause))),
      )
      yield* saveIdentity(spec.pidFile, identity).pipe(
        Effect.andThen(child.unref),
        Effect.uninterruptible,
        Effect.mapError((cause) => processError(`Could not retain workerd PID ${child.pid} in ${spec.pidFile}`, cause)),
      )
      return identity.pid
    }),
  )
})

const stillRunning = (
  spec: DetachedProcessSpec,
  identity: ProcessIdentity,
): Effect.Effect<boolean, DetachedProcessError, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.map(
    inspect(identity.pid),
    Option.exists((current) => current.started === identity.started && current.argv === expectedCommand(spec)),
  )

const terminate = Effect.fnUntraced(function* (spec: DetachedProcessSpec, identity: ProcessIdentity) {
  const { pid } = identity
  if (!(yield* stillRunning(spec, identity))) {
    return
  }
  const command = ChildProcess.make('/bin/kill', ['-TERM', `${pid}`], { stdin: 'ignore' })
  const result = yield* runCommand(command).pipe(
    Effect.mapError((cause) => processError(`Could not stop workerd PID ${pid}`, cause)),
    Effect.timeoutOrElse({
      duration: inspectTimeout,
      orElse: () => Effect.fail(processError(`Timed out signaling PID ${pid}`)),
    }),
  )
  if (!commandSucceeded(result.status) && (yield* stillRunning(spec, identity))) {
    yield* processError(`Could not stop workerd PID ${pid}`, result.stderr.trim())
  }
  yield* stillRunning(spec, identity).pipe(
    Effect.repeat({ while: (running) => running, schedule: startupPoll }),
    Effect.timeoutOrElse({
      duration: shutdownTimeout,
      orElse: () => Effect.fail(processError(`Timed out stopping workerd PID ${pid}`)),
    }),
  )
})

export const stopDetachedProcess = Effect.fnUntraced(function* (spec: DetachedProcessSpec) {
  const owned = yield* findDetachedProcess(spec)
  if (Option.isSome(owned)) {
    yield* terminate(spec, owned.value)
  }
  const files = yield* FileSystem.FileSystem
  yield* files
    .remove(spec.pidFile, { force: true })
    .pipe(Effect.mapError((cause) => processError(`Could not remove ${spec.pidFile}`, cause)))
})
