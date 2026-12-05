import { DurableObject } from 'cloudflare:workers'

/** @typedef {{ COUNTER: DurableObjectNamespace<Counter>, REVISION: string }} Bindings */

/** @augments {DurableObject<Bindings>} */
export class Counter extends DurableObject {
  // oxlint-disable-next-line rules/no-raw-crypto -- This standalone workerd fixture marks each runtime incarnation without bundling dependencies.
  incarnation = crypto.randomUUID()

  /**
   * @param {DurableObjectState} state The state of this Durable Object instance.
   * @param {Bindings} bindings The bindings assigned by the deployment.
   */
  constructor(state, bindings) {
    super(state, bindings)
    state.storage.sql.exec('CREATE TABLE IF NOT EXISTS count (n INTEGER NOT NULL)')
    state.storage.sql.exec('INSERT INTO count SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM count)')
  }

  fetch() {
    const { n: count } = this.ctx.storage.sql.exec('UPDATE count SET n = n + 1 RETURNING n').one()
    return Response.json({ count, actor: this.incarnation, revision: this.env.REVISION })
  }
}

/** @type {{ fetch: (request: Request, bindings: Bindings) => Promise<Response> }} */
const worker = {
  async fetch(request, bindings) {
    const name = new URL(request.url).pathname
    return bindings.COUNTER.getByName(name).fetch(request)
  },
}

// oxlint-disable-next-line import/no-default-export -- workerd loads the fetch handler from the default export.
export default worker
