import { Option, Schema } from 'effect'
import { describe, expect, test } from 'vite-plus/test'

import { devStack, DevStackOptionsSchema } from './workerd-stacks.ts'

const decode = Schema.decodeUnknownOption(DevStackOptionsSchema)
const valid = { entry: 'app.ts', port: 18_241, stateDirectory: 'tmp', workerd: '/bin/workerd' }

describe('development stack API', () => {
  test('accepts a complete configuration and declares the workerd dev stack', () => {
    expect.hasAssertions()
    expect(Option.getOrUndefined(decode(valid))).toStrictEqual(valid)
    expect(devStack(valid).stackName).toBe('workerd-dev')
  })

  test.each([0, 65_536, 1.5])('rejects invalid port %s', (port) => {
    expect.hasAssertions()
    expect(Option.getOrUndefined(decode({ ...valid, port }))).toBeUndefined()
  })
})
