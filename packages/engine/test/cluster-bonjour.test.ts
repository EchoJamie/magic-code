import { describe, expect, test } from 'bun:test'
import { NATIVE_PROTOCOL } from '@magic/protocol'
import { buildBonjourAdvertisementArgs } from '../src/host/cluster/inbound.ts'

describe('buildBonjourAdvertisementArgs', () => {
  test('includes node and protocol TXT records when nodeId is provided', () => {
    const nodeId = 'a'.repeat(64)
    expect(buildBonjourAdvertisementArgs('Mac Studio', 47471, nodeId)).toEqual([
      '/usr/bin/dns-sd',
      '-R',
      'Mac Studio',
      '_magiccode._tcp',
      'local',
      '47471',
      `node=${nodeId}`,
      `v=${NATIVE_PROTOCOL}`,
    ])
  })

  test('omits node TXT record when nodeId is absent while keeping protocol version', () => {
    expect(buildBonjourAdvertisementArgs('MacBook Pro', 48000)).toEqual([
      '/usr/bin/dns-sd',
      '-R',
      'MacBook Pro',
      '_magiccode._tcp',
      'local',
      '48000',
      `v=${NATIVE_PROTOCOL}`,
    ])
  })
})
