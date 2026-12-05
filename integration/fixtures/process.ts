/* oxlint-disable rules/no-node-imports -- Test subprocesses need POSIX process groups and ownership checks. */
import { execFile, spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
/* oxlint-enable rules/no-node-imports */

import { Predicate } from 'effect'

import { hasErrorCode, IntegrationError } from './error.ts'

// oxlint-disable-next-line typescript/strict-void-return -- Node's execFile callback overload also returns its ChildProcess handle.
const execute = promisify(execFile)
const maxLogLength = 32_768
const shutdownTimeout = 5000
const success = 0

type Exit = { code: number | null; signal: NodeJS.Signals | null } | { error: Error }

interface Command {
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
}

interface ManagedProcess {
  running: () => boolean
  output: () => string
  wait: (timeout: number) => Promise<Exit>
  signal: (signal: NodeJS.Signals) => void
  stop: () => Promise<void>
}

const raceExit = async (exited: Promise<Exit>, timeout: number): Promise<Exit | undefined> => {
  const timer = new AbortController()
  try {
    return await Promise.race([exited, delay(timeout, undefined, { signal: timer.signal })])
  } finally {
    timer.abort()
  }
}

export const sendSignal = (pid: number, signal: NodeJS.Signals): void => {
  try {
    process.kill(pid, signal)
  } catch (error) {
    if (!hasErrorCode(error, 'ESRCH')) {
      throw error
    }
  }
}

export const startCommand = ({ args, cwd, env }: Command): ManagedProcess => {
  const child = spawn('bash', args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const exited = Promise.withResolvers<Exit>()
  const status = { closed: false }
  child.once('error', (error) => {
    status.closed = true
    exited.resolve({ error })
  })
  child.once('close', (code, signal) => {
    status.closed = true
    exited.resolve({ code, signal })
  })
  const log = { text: '' }
  const append = (chunk: string): void => {
    log.text = `${log.text}${chunk}`.slice(-maxLogLength)
  }
  child.stdout.setEncoding('utf8').on('data', append)
  child.stderr.setEncoding('utf8').on('data', append)
  const signal = (kind: NodeJS.Signals): void => {
    if (Predicate.isNotNullish(child.pid)) {
      sendSignal(-child.pid, kind)
    }
  }
  return {
    running: () => !status.closed,
    output: () => log.text,
    wait: async (timeout) => {
      const result = await raceExit(exited.promise, timeout)
      if (Predicate.isNotNullish(result)) {
        return result
      }
      throw new IntegrationError({ message: `bash ${args.join(' ')} timed out\n${log.text}`, cause: undefined })
    },
    signal,
    stop: async () => {
      if (status.closed) {
        return
      }
      signal('SIGTERM')
      if (Predicate.isNotNullish(await raceExit(exited.promise, shutdownTimeout))) {
        return
      }
      signal('SIGKILL')
      if (Predicate.isNullish(await raceExit(exited.promise, shutdownTimeout))) {
        throw new IntegrationError({ message: `Could not stop bash ${args.join(' ')}\n${log.text}`, cause: undefined })
      }
    },
  }
}

export const runCommand = async (command: Command, timeout: number): Promise<string> => {
  const child = startCommand(command)
  try {
    const result = await child.wait(timeout)
    if ('error' in result) {
      throw result.error
    }
    if (result.code !== success) {
      throw new IntegrationError({
        message: `bash ${command.args.join(' ')} exited with ${result.code ?? result.signal}\n${child.output()}`,
        cause: undefined,
      })
    }
    return child.output()
  } finally {
    await child.stop()
  }
}

export const workerdPids = async (socketArgument: string, state: string): Promise<number[]> => {
  const { stdout } = await execute('ps', ['-ww', '-axo', 'pid=,command='])
  return stdout.split('\n').flatMap((line) => {
    const fields = /^\s*(?<pid>\d+)\s+(?<command>.+)$/u.exec(line)?.groups
    const { command, pid } = fields ?? {}
    if (Predicate.isNullish(pid) || Predicate.isNullish(command)) {
      return []
    }
    if (!command.includes('/workerd serve ') || !command.includes(`${socketArgument} `) || !command.includes(state)) {
      return []
    }
    return [Number(pid)]
  })
}
