import { describe, expect, test } from 'bun:test'
import { NATIVE_PROTOCOL } from '@magic/protocol'
import { buildBonjourAdvertisementArgs, buildNearbyBonjourAdvertisementArgs } from '../src/host/cluster/inbound.ts'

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

describe('buildNearbyBonjourAdvertisementArgs', () => {
  test('advertises v=2 _magicpair._tcp with node, name, and WSS listen port', () => {
    const nodeId = 'b'.repeat(64)
    expect(buildNearbyBonjourAdvertisementArgs('Jamie Mac', 47471, nodeId)).toEqual([
      '/usr/bin/dns-sd',
      '-R',
      'Jamie Mac',
      '_magicpair._tcp',
      'local',
      '47471',
      `node=${nodeId}`,
      'name=Jamie Mac',
      'v=2',
      'port=47471',
    ])
  })
})
