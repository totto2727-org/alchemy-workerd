/* oxlint-disable rules/no-node-imports -- The dev test atomically edits the real Worker source on disk. */
import { rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
/* oxlint-enable rules/no-node-imports */

import { Array, Predicate } from 'effect'
import { vi } from 'vite-plus/test'

import { IntegrationError } from './fixtures/error.ts'
import { probe } from './fixtures/http.ts'
import { allocatePorts, labTest, localhost } from './fixtures/lab.ts'
import { startCommand, workerdPids } from './fixtures/process.ts'

const poll = { timeout: 15_000, interval: 100 }
const sessionTimeout = 90_000

const editMessage = async (source: string, code: string): Promise<void> => {
  const draft = `${source}.tmp`
  await writeFile(draft, code)
  await rename(draft, source)
}

interface Dev {
  url: string
  pids: () => Promise<number[]>
  edit: (code: string) => Promise<void>
  log: () => string
  running: () => boolean
  interrupt: () => Promise<void>
}

const devTest = labTest.extend<{ dev: Dev }>({
  dev: async ({ lab }, provide) => {
    const port = await allocatePorts()
    const entry = path.join(lab.state, 'worker.ts')
    const source = path.join(lab.state, 'message.ts')
    await writeFile(
      entry,
      "import { message } from './message.ts'\nexport default { fetch: () => new Response(message) }\n",
    )
    await editMessage(source, "export const message = 'v1'\n")
    const child = startCommand({
      args: ['run-alchemy.sh', 'dev', '--stage', 'watch-check', '--no-input'],
      cwd: lab.root,
      env: { ...lab.env, LAB_DEV_ENTRY: entry, LAB_DEV_PORT: String(port) },
    })
    try {
      await provide({
        url: localhost(port),
        pids: async () => workerdPids(`--socket-addr=http=127.0.0.1:${port}`, lab.state),
        edit: async (code) => editMessage(source, code),
        log: child.output,
        running: child.running,
        interrupt: async () => {
          child.signal('SIGINT')
          const result = await child.wait(poll.timeout)
          if ('error' in result) {
            throw result.error
          }
        },
      })
    } finally {
      await child.stop()
    }
  },
})

interface Message {
  status: number
  body: string
}

const getMessage = async (url: string): Promise<Message | undefined> => {
  const response = await probe(url)
  return Predicate.isNullish(response) ? undefined : { status: response.status, body: await response.text() }
}

const waitForMessage = async (dev: Dev, body: string): Promise<boolean> =>
  vi.waitUntil(async () => {
    if (!dev.running()) {
      throw new IntegrationError({ message: `Alchemy dev exited before serving ${body}`, cause: undefined })
    }
    const message = await getMessage(dev.url)
    return message?.status === 200 && message.body === body
  }, poll)

const editAndReadPids = async (dev: Dev, revision: string): Promise<number[]> => {
  await dev.edit(`export const message = '${revision}'\n`)
  await waitForMessage(dev, revision)
  return dev.pids()
}

const observeDev = async (dev: Dev): Promise<{ pids: number[][]; lastGood: Message | undefined }> => {
  try {
    await waitForMessage(dev, 'v1')
    const original = await dev.pids()
    const afterEdit = await editAndReadPids(dev, 'v2')
    await dev.edit('export const message = ;\n')
    await vi.waitUntil(() => dev.log().includes('Unexpected token'), poll)
    const lastGood = await getMessage(dev.url)
    const afterFix = await editAndReadPids(dev, 'v3')
    await dev.interrupt()
    await vi.waitUntil(async () => {
      const remaining = await dev.pids()
      const message = await getMessage(dev.url)
      return !Array.isArrayNonEmpty(remaining) && Predicate.isNullish(message)
    }, poll)
    return { pids: [original, afterEdit, afterFix], lastGood }
  } catch (error) {
    throw new IntegrationError({ message: `Alchemy dev output:\n${dev.log()}`, cause: error })
  }
}

devTest(
  'reloads the same workerd, keeps the last good bundle after an invalid edit, and shuts down',
  { timeout: sessionTimeout },
  async ({ dev, expect }) => {
    expect.hasAssertions()

    const result = await observeDev(dev)
    const [original] = result.pids

    expect(original).toHaveLength(1)
    expect(result.pids).toStrictEqual([original, original, original])
    expect(result.lastGood).toStrictEqual({ status: 200, body: 'v2' })
  },
)
