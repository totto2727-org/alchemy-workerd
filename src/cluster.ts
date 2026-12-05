import type { ConfiguredStack, Output } from 'alchemy'
import { AlchemyContext, Resource, Stack, localState } from 'alchemy'
import * as Provider from 'alchemy/Provider'
import {
  Config,
  ConfigProvider,
  Data,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Schedule,
  String,
} from 'effect'
import type { Digest } from 'effect/crypto'
import { HttpClient } from 'effect/http'
import { ChildProcess } from 'effect/process'

import type { DetachedProcessSpec } from './detached-process.ts'
import {
  commandSucceeded,
  findDetachedProcess,
  runCommand,
  startDetachedProcess,
  stopDetachedProcess,
} from './detached-process.ts'

export interface ClusterStackOptions {
  stateDirectory: string
  workerd: string
  config: string
  basePort: number
  name: string
  deploymentConfig: string
  digest: string
}

interface NodeStatus {
  pid: number
  base: string
  smoke: string
  docs: string
  peer: string
}

type NodeOptions = Pick<ClusterStackOptions, 'stateDirectory' | 'workerd' | 'config' | 'basePort'>
type PublishOptions = Pick<ClusterStackOptions, 'workerd' | 'name' | 'deploymentConfig' | 'digest'>
type ClusterProps = NodeOptions & { receipt: string; digest: string }
interface PublishedDeployment {
  receipt: string
}
interface ClusterStatus {
  nodes: NodeStatus[]
}

type DeploymentResource = Resource<'Lab.WorkerdDeployment', PublishOptions, PublishedDeployment>
type ClusterResource = Resource<'Lab.WorkerdCluster', ClusterProps, ClusterStatus>
const Deployment = Resource<DeploymentResource>('Lab.WorkerdDeployment')
const Cluster = Resource<ClusterResource>('Lab.WorkerdCluster')

const loopback = '127.0.0.1'
const smokeOffset = 10
const docsOffset = 20
const peerOffset = 30
const secondNodeOffset = 1
const maxTcpPort = 65_535
const httpOk = 200
const readinessPoll = Schedule.spaced('100 millis')
const requestTimeout = '700 millis'
const readinessTimeout = '10 seconds'
const publishTimeout = '60 seconds'

export const maxClusterBasePort = maxTcpPort - peerOffset - secondNodeOffset

const workerdEnvironment = Config.all({
  PATH: Config.String('PATH').pipe(Config.withDefault('/usr/bin:/bin')),
  AWS_ACCESS_KEY_ID: Config.NonEmptyString('AWS_ACCESS_KEY_ID'),
  AWS_SECRET_ACCESS_KEY: Config.Redacted('AWS_SECRET_ACCESS_KEY'),
  AWS_ENDPOINT_URL: Config.NonEmptyString('AWS_ENDPOINT_URL'),
  AWS_REGION: Config.NonEmptyString('AWS_REGION'),
  WORKERD_CLUSTER_KEY: Config.Redacted('WORKERD_CLUSTER_KEY'),
  WORKERD_CLUSTER_BUCKET: Config.NonEmptyString('WORKERD_CLUSTER_BUCKET'),
})

type WorkerdEnvironment = Config.Success<typeof workerdEnvironment>

class WorkerdClusterError extends Data.TaggedError('WorkerdClusterError')<{
  message: string
  cause: unknown
}> {}

const clusterError = (message: string, cause?: unknown): WorkerdClusterError =>
  new WorkerdClusterError({
    message,
    cause,
  })

const nodes = [
  { name: 'a', offset: 0 },
  { name: 'b', offset: secondNodeOffset },
] as const

type Node = (typeof nodes)[number]

const address = (port: number): string => `${loopback}:${port}`
const httpUrl = (socket: string): string => `http://${socket}`

type NodeUrls = Omit<NodeStatus, 'pid'>

interface NodeSpec extends DetachedProcessSpec {
  disk: string
  cache: string
  urls: NodeUrls
}

const describeNode = (
  node: Node,
  { basePort, config, stateDirectory, workerd }: NodeOptions,
  path: Path.Path,
): NodeSpec => {
  const base = basePort + node.offset
  const endpoints = {
    base: address(base),
    smoke: address(base + smokeOffset),
    docs: address(base + docsOffset),
    peer: address(base + peerOffset),
  }
  const disk = path.join(stateDirectory, `do-${node.name}`)
  const cache = path.join(stateDirectory, `cache-${node.name}`)
  const args = [
    'serve',
    '--experimental',
    '--verbose',
    '--cluster-addr',
    endpoints.peer,
    '--socket-addr',
    `base=${endpoints.base}`,
    '--socket-addr',
    `smoke=${endpoints.smoke}`,
    '--socket-addr',
    `docs=${endpoints.docs}`,
    '--directory-path',
    `do-storage=${disk}`,
    '--directory-path',
    `docs-cache=${cache}`,
    config,
  ]
  return {
    executable: workerd,
    args,
    disk,
    cache,
    pidFile: path.join(stateDirectory, `node-${node.name}.pid`),
    logFile: path.join(stateDirectory, `node-${node.name}.log`),
    urls: {
      base: httpUrl(endpoints.base),
      smoke: httpUrl(endpoints.smoke),
      docs: httpUrl(endpoints.docs),
      peer: httpUrl(endpoints.peer),
    },
  }
}

const publish = Effect.fnUntraced(function* ({ name, deploymentConfig, workerd }: PublishOptions) {
  const path = yield* Path.Path
  const env = yield* workerdEnvironment
  const command = ChildProcess.make(
    workerd,
    ['deploy', '--experimental', deploymentConfig, '--name', name, '--bucket', env.WORKERD_CLUSTER_BUCKET],
    { cwd: path.dirname(deploymentConfig), env, stdin: 'ignore' },
  )
  const result = yield* runCommand(command).pipe(
    Effect.mapError((cause) => clusterError(`Could not publish workerd deployment ${name}`, cause)),
    Effect.timeoutOrElse({
      duration: publishTimeout,
      orElse: () => Effect.fail(clusterError(`Timed out publishing ${name}`)),
    }),
  )
  if (!commandSucceeded(result.status)) {
    return yield* clusterError(`Could not publish workerd deployment ${name}: ${result.stderr.trim()}`, result.status)
  }
  const receipt = result.stdout.trim()
  if (String.isEmpty(receipt)) {
    return yield* clusterError(`workerd returned no receipt for ${name}`)
  }
  return { receipt }
})

const probeReady = (url: string): Effect.Effect<boolean, never, HttpClient.HttpClient> =>
  HttpClient.get(url).pipe(
    Effect.flatMap((response) => Effect.as(response.arrayBuffer, response.status === httpOk)),
    Effect.orElseSucceed(() => false),
    Effect.timeoutOption(requestTimeout),
    Effect.map(Option.getOrElse(() => false)),
  )

const awaitReady = Effect.fnUntraced(function* <E, R>(node: NodeSpec, running: Effect.Effect<boolean, E, R>) {
  const url = `${node.urls.peer}/ready`
  const check = Effect.gen(function* () {
    if (!(yield* running)) {
      return yield* clusterError(`workerd exited before ${url} was ready. See ${node.logFile}`)
    }
    return yield* probeReady(url)
  })
  yield* check.pipe(
    Effect.repeat({ while: (ready) => !ready, schedule: readinessPoll }),
    Effect.timeoutOrElse({
      duration: readinessTimeout,
      orElse: () => Effect.fail(clusterError(`Timed out waiting for ${url}. See ${node.logFile}`)),
    }),
  )
})

const startNode = Effect.fnUntraced(function* (node: Node, options: NodeOptions, environment: WorkerdEnvironment) {
  const path = yield* Path.Path
  const files = yield* FileSystem.FileSystem
  const spec = describeNode(node, options, path)
  const existing = yield* findDetachedProcess(spec)
  if (Option.isSome(existing)) {
    yield* awaitReady(spec, findDetachedProcess(spec).pipe(Effect.map(Option.isSome)))
    return { pid: existing.value.pid, ...spec.urls }
  }
  yield* Effect.forEach([spec.disk, spec.cache], (directory) => files.makeDirectory(directory, { recursive: true }), {
    discard: true,
  }).pipe(Effect.mapError((cause) => clusterError(`Could not prepare storage for node ${node.name}`, cause)))
  const env = { ...environment, WORKERD_LAB_NODE: node.name }
  const pid = yield* startDetachedProcess(spec, env, (running) => awaitReady(spec, running))
  return { pid, ...spec.urls }
})

const stopNode = Effect.fnUntraced(function* (node: Node, options: NodeOptions) {
  const path = yield* Path.Path
  yield* stopDetachedProcess(describeNode(node, options, path))
})

const sameCluster = (previous: ClusterProps, next: ClusterProps): boolean =>
  previous.receipt === next.receipt &&
  previous.digest === next.digest &&
  previous.workerd === next.workerd &&
  previous.config === next.config &&
  previous.basePort === next.basePort &&
  previous.stateDirectory === next.stateDirectory

const deploymentProvider = Provider.succeed(Deployment, {
  reconcile: ({ news }) => publish(news),
  delete: () => Effect.void,
})

const clusterProvider = Provider.succeed(Cluster, {
  reconcile: ({ news, olds, session }) =>
    Effect.gen(function* () {
      const env = yield* workerdEnvironment
      const restart = Predicate.isNullish(olds) || !sameCluster(olds, news)
      const reconcileNode = Effect.fnUntraced(function* (node: Node) {
        if (restart) {
          yield* stopNode(node, olds ?? news)
        }
        const ready = yield* startNode(node, news, env)
        yield* session.note(`Node ${node.name} is ready`)
        return ready
      })
      const ready = yield* Effect.forEach(nodes, reconcileNode, { concurrency: 1 })
      return { nodes: ready }
    }),
  delete: ({ olds }) => Effect.forEach(nodes, (node) => stopNode(node, olds), { concurrency: 1, discard: true }),
})

const providers = Layer.merge(deploymentProvider, clusterProvider)

interface ClusterStackOutput {
  receipt: Output<string>
  nodes: Output<NodeStatus[]>
}

type ClusterOptionServices = FileSystem.FileSystem | Path.Path | Digest.Digest
type ClusterServices =
  | ClusterOptionServices
  | AlchemyContext
  | Provider.Provider<DeploymentResource>
  | Provider.Provider<ClusterResource>
export type ClusterStack = ConfiguredStack<ClusterStackOutput, NoInfer<ClusterServices>>

export const makeClusterStack = (
  options: Effect.Effect<ClusterStackOptions, Config.ConfigError, ClusterOptionServices>,
): ClusterStack =>
  Stack(
    'workerd-cluster',
    { providers, state: localState() },
    Effect.gen(function* () {
      if ((yield* AlchemyContext).dev) {
        return yield* Effect.fail(
          new Config.ConfigError(
            new ConfigProvider.SourceError({ message: 'Use the dedicated local dev stack instead.' }),
          ),
        )
      }
      const { name, deploymentConfig, digest, stateDirectory, workerd, config, basePort } = yield* options
      const deployment = yield* Deployment('PublishToBucket', { name, deploymentConfig, digest, workerd })
      const cluster = yield* Cluster('LocalNodes', {
        receipt: deployment.receipt,
        digest,
        stateDirectory,
        workerd,
        config,
        basePort,
      })
      return { receipt: deployment.receipt, nodes: cluster.nodes }
    }),
  )

export const clusterStack = (options: ClusterStackOptions): ClusterStack => makeClusterStack(Effect.succeed(options))
