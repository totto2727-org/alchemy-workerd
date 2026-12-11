import { Option, Predicate, Schema } from 'effect'
import { vi } from 'vite-plus/test'

import { clusterTest } from './fixtures/cluster.ts'
import { IntegrationError } from './fixtures/error.ts'
import { get, probe } from './fixtures/http.ts'

const CounterJson = Schema.Struct({
  count: Schema.Int,
  actor: Schema.NonEmptyString,
  revision: Schema.Literals(['v1', 'v2']),
})
const decodeCounter = Schema.decodeUnknownOption(Schema.fromJsonString(CounterJson))
const sessionTimeout = 180_000
const poll = { timeout: 15_000, interval: 100 }

type Counter = typeof CounterJson.Type

const increment = async (base: string, name: string): Promise<Counter> => {
  const url = new URL(name, base).href
  const response = await get(url)
  const body = await response.text()
  if (response.status !== 200) {
    throw new IntegrationError({ message: `${url} responded with ${response.status}: ${body}`, cause: undefined })
  }
  const counter = decodeCounter(body)
  if (Option.isNone(counter)) {
    throw new IntegrationError({ message: `Invalid counter response from ${url}: ${body}`, cause: undefined })
  }
  return counter.value
}

const status = async (url: string): Promise<number | undefined> => {
  const response = await probe(url)
  await response?.body?.cancel()
  return response?.status
}

const text = async (url: string): Promise<string> => {
  const response = await get(url)
  return response.text()
}

clusterTest(
  'deploys to both nodes, keeps an unchanged release in place, rolls out a new revision, and destroys the cluster',
  { timeout: sessionTimeout },
  async ({ cluster, expect }) => {
    expect.hasAssertions()

    const { nodeA, nodeB } = cluster
    const activePids = async (): Promise<number[][]> => Promise.all([nodeA.pids(), nodeB.pids()])
    await cluster.deploy()
    const initial = {
      ready: await Promise.all([status(nodeA.ready), status(nodeB.ready)]),
      nodes: await Promise.all([text(nodeA.base), text(nodeB.base)]),
      counts: [await increment(nodeA.smoke, '/rollout'), await increment(nodeB.smoke, '/rollout')],
    }
    const originalPids = await activePids()
    await cluster.deploy()
    const unchangedPids = await activePids()
    await cluster.deployV2()
    const updatedPids = await activePids()
    const updated = [await increment(nodeA.smoke, '/rollout'), await increment(nodeB.smoke, '/rollout')]
    await cluster.destroy()
    await vi.waitUntil(async () => {
      const ready = await Promise.all([status(nodeA.ready), status(nodeB.ready)])
      return ready.every((result) => Predicate.isNullish(result))
    }, poll)

    expect(initial).toMatchObject({
      ready: [200, 200],
      nodes: ['a', 'b'],
      counts: [
        { count: 1, revision: 'v1' },
        { count: 2, revision: 'v1' },
      ],
    })
    expect(originalPids.map((pids) => pids.length)).toStrictEqual([1, 1])
    expect(unchangedPids).toStrictEqual(originalPids)
    expect(updatedPids.map((pids, index) => pids.length === 1 && pids[0] !== originalPids[index]?.[0])).toStrictEqual([
      true,
      true,
    ])
    expect(updated).toMatchObject([
      { count: 3, revision: 'v2' },
      { count: 4, revision: 'v2' },
    ])
  },
)

clusterTest(
  'shares the durable counter across both nodes and takes over with persisted state after node A stops',
  { timeout: sessionTimeout },
  async ({ cluster, expect }) => {
    expect.hasAssertions()

    await cluster.deploy()
    const first = await increment(cluster.nodeA.smoke, '/failover')
    const second = await increment(cluster.nodeB.smoke, '/failover')

    expect(first).toMatchObject({ count: 1, revision: 'v1' })
    expect(second).toStrictEqual({ count: 2, revision: 'v1', actor: first.actor })

    await cluster.stopA()
    const third = await increment(cluster.nodeB.smoke, '/failover')

    expect(third).toMatchObject({ count: 3, revision: 'v1' })
    expect(third.actor).not.toBe(first.actor)
  },
)
