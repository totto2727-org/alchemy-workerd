/* oxlint-disable rules/no-node-imports -- The fixture stages a native workerd payload outside the repo checkout. */
// oxlint-disable-next-line rules/no-raw-crypto -- LAB_DIGEST identifies content sent to the real deployment CLI.
import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
/* oxlint-enable rules/no-node-imports */

import { Array } from 'effect'
import { vi } from 'vite-plus/test'

import { hasErrorCode, IntegrationError } from './error.ts'
import { probe } from './http.ts'
import { allocatePorts, labTest, localhost } from './lab.ts'
import { runCommand, sendSignal, startCommand, workerdPids } from './process.ts'

const offset = { baseB: 1, smokeA: 10, smokeB: 11, docsA: 20, docsB: 21, peerA: 30, peerB: 31, store: 40 }
const cliTimeout = 60_000
const readinessTimeout = 15_000
const bucketPollInterval = 200
const nodeLogTail = 4096
const stopTimeout = 6000

interface NodeEndpoint {
  ready: string
  base: string
  smoke: string
  pids: () => Promise<number[]>
}

interface Cluster {
  nodeA: NodeEndpoint
  nodeB: NodeEndpoint
  deploy: () => Promise<string>
  deployV2: () => Promise<string>
  destroy: () => Promise<string>
  stopA: () => Promise<void>
}

interface Ports {
  base: number
  smoke: number
  peer: number
}

const endpoint = ({ base, smoke, peer }: Ports, state: string): NodeEndpoint => ({
  ready: localhost(peer, '/ready'),
  base: localhost(base),
  smoke: localhost(smoke),
  pids: async () => workerdPids(`--cluster-addr 127.0.0.1:${peer}`, state),
})

const stopNode = async (node: NodeEndpoint, signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM'): Promise<void> => {
  const pids = await node.pids()
  pids.forEach((pid) => {
    sendSignal(pid, signal)
  })
  await vi.waitFor(
    async () => {
      const running = await node.pids()
      if (Array.isArrayNonEmpty(running)) {
        throw new IntegrationError({
          message: `Still running on ${node.ready}: ${running.join(', ')}`,
          cause: undefined,
        })
      }
    },
    { timeout: stopTimeout },
  )
}

const cleanupNode = async (node: NodeEndpoint): Promise<void> => {
  try {
    await stopNode(node)
  } catch (error) {
    try {
      await stopNode(node, 'SIGKILL')
    } catch (killError) {
      throw new IntegrationError({
        message: `Failed to clean up workerd on ${node.ready}: ${String(killError)}`,
        cause: error,
      })
    }
  }
}

const waitForStore = async (store: ReturnType<typeof startCommand>, port: number): Promise<void> => {
  try {
    await vi.waitUntil(
      async () => {
        if (!store.running()) {
          throw new IntegrationError({ message: 'RustFS exited before binding its health listener', cause: undefined })
        }
        const response = await probe(localhost(port, '/health'))
        await response?.body?.cancel()
        return response?.ok === true
      },
      { timeout: readinessTimeout },
    )
  } catch (error) {
    throw new IntegrationError({ message: `RustFS failed to start\n${store.output()}`, cause: error })
  }
}

const stageV2 = async (root: string, state: string): Promise<NodeJS.ProcessEnv> => {
  const source = path.join(root, 'examples/smoke')
  const directory = path.join(state, 'counter-v2')
  const config = path.join(directory, 'deployment.capnp')
  const worker = path.join(directory, 'counter.js')
  const revision = 'v2'
  await mkdir(directory)
  await Promise.all([
    copyFile(path.join(source, 'deployment.capnp'), config),
    copyFile(path.join(source, 'counter.js'), worker),
    writeFile(path.join(directory, 'revision.txt'), revision),
  ])
  const [configBytes, workerBytes] = await Promise.all([readFile(config), readFile(worker)])
  return {
    LAB_CONFIG: config,
    LAB_DIGEST: createHash('sha256').update(configBytes).update(workerBytes).update(revision).digest('hex'),
  }
}

const readNodeLogs = async (state: string): Promise<string> => {
  const logs = await Promise.all(
    ['node-a.log', 'node-b.log'].map(async (name) => {
      try {
        const text = await readFile(path.join(state, name), 'utf8')
        return `${name}:\n${text.slice(-nodeLogTail)}`
      } catch (error) {
        return hasErrorCode(error, 'ENOENT') ? '' : `${name}: ${String(error)}`
      }
    }),
  )
  return logs.join('\n')
}

export const clusterTest = labTest.extend<{ cluster: Cluster }>({
  cluster: async ({ lab }, provide) => {
    const start = await allocatePorts(...Object.values(offset))
    const storePort = start + offset.store
    const nodeA = endpoint({ base: start, smoke: start + offset.smokeA, peer: start + offset.peerA }, lab.state)
    const nodeB = endpoint(
      { base: start + offset.baseB, smoke: start + offset.smokeB, peer: start + offset.peerB },
      lab.state,
    )
    const cwd = lab.root
    const env = {
      ...lab.env,
      LAB_CONFIG: '',
      LAB_DEPLOYMENT: 'lab-counter',
      LAB_DIGEST: '',
      LAB_CLUSTER_BASE_PORT: String(start),
      LAB_STORE_PORT: String(storePort),
      RUSTFS_CONSOLE_ENABLE: 'false',
    }
    const store = startCommand({ args: ['store.sh', 'serve'], cwd, env })
    const alchemy = async (command: 'deploy' | 'destroy', overrides: NodeJS.ProcessEnv = {}): Promise<string> => {
      try {
        return await runCommand(
          {
            args: ['run-alchemy.sh', command, '--stage', 'integration', '--no-input', '--yes'],
            cwd,
            env: { ...env, ...overrides },
          },
          cliTimeout,
        )
      } catch (error) {
        throw new IntegrationError({
          message: `Alchemy ${command} failed.\n${await readNodeLogs(lab.state)}`,
          cause: error,
        })
      }
    }
    const destroy = async (): Promise<string> => alchemy('destroy')
    try {
      await waitForStore(store, storePort)
      // RustFS liveness can succeed before it accepts signed bucket requests.
      await vi.waitFor(
        async () => {
          await runCommand({ args: ['store.sh', 'bucket'], cwd, env }, readinessTimeout)
        },
        { timeout: readinessTimeout, interval: bucketPollInterval },
      )
      await provide({
        nodeA,
        nodeB,
        deploy: async () => alchemy('deploy'),
        deployV2: async () => alchemy('deploy', await stageV2(lab.root, lab.state)),
        destroy,
        stopA: async () => {
          await stopNode(nodeA)
        },
      })
    } finally {
      try {
        const pids = [...(await nodeA.pids()), ...(await nodeB.pids())]
        if (Array.isArrayNonEmpty(pids)) {
          await destroy()
        }
      } finally {
        try {
          await Promise.all([cleanupNode(nodeA), cleanupNode(nodeB)])
        } finally {
          await store.stop()
        }
      }
    }
  },
})
