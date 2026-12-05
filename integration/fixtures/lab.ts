/* oxlint-disable rules/no-node-imports -- Vitest owns temporary directories and loopback port reservations. */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
/* oxlint-enable rules/no-node-imports */

import { Predicate } from 'effect'
import { test } from 'vite-plus/test'

import { hasErrorCode, IntegrationError } from './error.ts'

const root = fileURLToPath(new URL('../../', import.meta.url))
const loopback = '127.0.0.1'
const firstFixturePort = 10_000
const fixturePortSpan = 20_000
const allocationAttempts = 20
const baseOffset = 0
const oneAttempt = 1

type Reservation = () => Promise<void>

const reservePort = async (port: number): Promise<Reservation> => {
  const server = createServer()
  const listening = Promise.withResolvers<undefined>()
  server.once('error', listening.reject)
  server.listen({ host: loopback, port, exclusive: true }, () => {
    listening.resolve(undefined)
  })
  await listening.promise
  return async () => {
    const closed = Promise.withResolvers<undefined>()
    // oxlint-disable-next-line promise/prefer-await-to-callbacks -- Server.close reports completion through its Node callback.
    server.close((error) => {
      if (error) {
        closed.reject(error)
      } else {
        closed.resolve(undefined)
      }
    })
    return closed.promise
  }
}

const tryReservePorts = async (offsets: number[]): Promise<number | undefined> => {
  // Outgoing connections can claim released ports in the OS ephemeral range before workerd starts.
  const base = firstFixturePort + Math.floor(Math.random() * fixturePortSpan)
  const results = await Promise.allSettled([baseOffset, ...offsets].map(async (offset) => reservePort(base + offset)))
  try {
    const failures = results.flatMap((result) => (result.status === 'rejected' ? [result.reason as unknown] : []))
    const unexpected = failures.find((cause) => !hasErrorCode(cause, 'EADDRINUSE'))
    if (Predicate.isNotNullish(unexpected)) {
      throw new IntegrationError({ message: `Could not reserve port block ${base}`, cause: unexpected })
    }
    return failures.length === baseOffset ? base : undefined
  } finally {
    const reservations = results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []))
    await Promise.all(reservations.map(async (close) => close()))
  }
}

const selectPorts = async (offsets: number[], remaining: number): Promise<number> => {
  const port = await tryReservePorts(offsets)
  if (Predicate.isNotNullish(port)) {
    return port
  }
  if (remaining > oneAttempt) {
    return selectPorts(offsets, remaining - oneAttempt)
  }
  throw new IntegrationError({
    message: `Could not allocate loopback ports for offsets ${offsets.join(', ')}`,
    cause: undefined,
  })
}

export const allocatePorts = async (...offsets: number[]): Promise<number> => selectPorts(offsets, allocationAttempts)

export const localhost = (port: number, pathname = '/'): string => `http://${loopback}:${port}${pathname}`

interface Lab {
  root: string
  state: string
  env: NodeJS.ProcessEnv
}

export const labTest = test.extend<{ lab: Lab }>({
  // oxlint-disable-next-line eslint/no-empty-pattern -- Vitest fixture dependencies must be declared by destructuring.
  lab: async ({}, provide) => {
    const tmp = path.join(root, 'tmp')
    await mkdir(tmp, { recursive: true })
    const state = await mkdtemp(path.join(tmp, 'vitest-'))
    // oxlint-disable-next-line node/no-process-env -- Preserve the host PATH and HOME without changing the test runner's environment.
    const env = { ...process.env, LAB_STATE_DIR: state }
    try {
      await provide({ root, state, env })
    } finally {
      await rm(state, { recursive: true, force: true })
    }
  },
})
