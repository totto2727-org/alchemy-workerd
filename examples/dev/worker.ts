import { message } from './message.ts'

const worker = { fetch: (): Response => new Response(message) }

// oxlint-disable-next-line import/no-default-export -- workerd loads the fetch handler from the default export.
export default worker
