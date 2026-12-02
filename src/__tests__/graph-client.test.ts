import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GraphClient } from '../graph-client'
import { PortDataType, PortData, PortValue } from '../types'

class FakeSocket {
  static last: FakeSocket | null = null
  binaryType = ''
  readyState = 0
  sent: ArrayBuffer[] = []
  onopen: (() => void) | null = null
  onmessage: ((event: { data: ArrayBuffer }) => void) | null = null
  onclose: ((event: { wasClean: boolean; code: number; reason: string }) => void) | null = null
  constructor(readonly url: string) {
    FakeSocket.last = this
  }
  send(data: ArrayBuffer) {
    if (this.readyState === 0) throw new Error('InvalidStateError')
    this.sent.push(data)
  }
  close() {}
}

const f32 = (n: number): PortValue => ({ dataType: PortDataType.Float32, shape: [1], array: new Float32Array([n]) })
const first = (values: PortValue[]) => (values[0].array as Float32Array)[0]

/** Bytes of an input message (event 0x00); outputs use the same layout with event 0x01. */
function serialize(client: GraphClient, data: PortData): ArrayBuffer {
  return (client as unknown as { serializePortData(data: PortData): ArrayBuffer }).serializePortData(data)
}

function emit(client: GraphClient, portName: string, n: number) {
  const buffer = serialize(client, { portName, values: [f32(n)] })
  new Uint8Array(buffer)[0] = 0x01
  FakeSocket.last!.onmessage!({ data: buffer })
}

/** fetch of the current value, resolved by the test. */
/** Requests for output values wait until answered; the engine wants no token (its capabilities: 404). */
function deferredFetch(client: GraphClient) {
  const pending = new Map<string, (n: number | null | 'none') => void>()
  vi.stubGlobal('fetch', (url: string) => {
    if (!url.includes('/outputs/')) return Promise.resolve({ ok: false, status: 404 })
    const port = decodeURIComponent(url.split('/outputs/')[1].split('/')[0])
    return new Promise(resolve => {
      pending.set(port, n => {
        if (n === null) return resolve({ ok: false, status: 500 })
        if (n === 'none') return resolve({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(0) })
        const buffer = serialize(client, { portName: port, values: [f32(n)] })
        resolve({ ok: true, status: 200, arrayBuffer: async () => buffer.slice(2 + port.length) })
      })
    })
  })
  // The request leaves after the engine's access is known: answer once it has
  return async (port: string, n: number | null | 'none') => {
    await settle()
    pending.get(port)!(n)
  }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0))

describe('GraphClient.subscribeOutput', () => {
  let client: GraphClient
  beforeEach(() => {
    vi.stubGlobal('WebSocket', FakeSocket)
    client = new GraphClient('h:8000', 'g')
    client.connect()
  })
  afterEach(() => vi.unstubAllGlobals())

  it('delivers values of its port only, until stopped', () => {
    const seen: number[] = []
    const stop = client.subscribeOutput('level', values => seen.push(first(values)))
    emit(client, 'level', 1)
    emit(client, 'other', 9)
    emit(client, 'level', 2)
    stop()
    emit(client, 'level', 3)
    expect(seen).toEqual([1, 2])
  })

  it('delivers the current value first when asked', async () => {
    const answer = deferredFetch(client)
    const seen: number[] = []
    client.subscribeOutput('level', values => seen.push(first(values)), { current: true })
    await answer('level', 7)
    await settle()
    emit(client, 'level', 8)
    expect(seen).toEqual([7, 8])
  })

  it('drops the current value when a new one arrived before it', async () => {
    const answer = deferredFetch(client)
    const seen: number[] = []
    client.subscribeOutput('level', values => seen.push(first(values)), { current: true })
    emit(client, 'level', 8)
    await answer('level', 7) // older than 8
    await settle()
    expect(seen).toEqual([8])
  })

  it('delivers no current value while the port has none (empty body)', async () => {
    const answer = deferredFetch(client)
    const seen: number[] = []
    const errors: unknown[] = []
    client.subscribeOutput('level', values => seen.push(first(values)), { current: true, onError: e => errors.push(e) })
    await answer('level', 'none')
    await settle()
    expect(seen).toEqual([])
    expect(errors).toEqual([])
  })

  it('reads an empty body as no value', async () => {
    const answer = deferredFetch(client)
    const fetched = client.fetchOutputValues('level')
    await answer('level', 'none')
    expect(await fetched).toEqual([])
  })

  it('hands the current value to its own callback when given one', async () => {
    const answer = deferredFetch(client)
    const live: number[] = []
    const current: number[] = []
    client.subscribeOutput('clear', values => live.push(first(values)), { current: values => current.push(first(values)) })
    await answer('clear', 1)
    await settle()
    expect(live).toEqual([])
    expect(current).toEqual([1])
  })

  it('reports nothing after it is stopped', async () => {
    const answer = deferredFetch(client)
    const seen: number[] = []
    const errors: unknown[] = []
    const stop = client.subscribeOutput('a', values => seen.push(first(values)), { current: true, onError: e => errors.push(e) })
    const stopB = client.subscribeOutput('b', () => {}, { current: true, onError: e => errors.push(e) })
    stop()
    await answer('a', 1)
    await answer('b', null)
    await settle()
    expect(seen).toEqual([])
    expect(errors.length).toBe(1) // only b, still subscribed
    stopB()
  })
})

describe('GraphClient connection', () => {
  let client: GraphClient
  const input: PortData = { portName: 'go', values: [f32(1)] }
  beforeEach(() => {
    vi.stubGlobal('WebSocket', FakeSocket)
    client = new GraphClient('h:8000', 'g')
    client.connect()
  })
  afterEach(() => vi.unstubAllGlobals())

  it('says when its socket opened, and only then counts as connected', () => {
    const opened: number[] = []
    client.addOpenedCallback(() => opened.push(1))
    expect(client.connected).toBe(false)
    FakeSocket.last!.readyState = 1
    FakeSocket.last!.onopen!()
    expect(opened).toEqual([1])
    expect(client.connected).toBe(true)
  })

  it('passes the close code and reason to its close callbacks, old ones still called with wasClean first', () => {
    const seen: unknown[][] = []
    client.addClosedCallback((...args) => seen.push(args))
    client.addClosedCallback(wasClean => seen.push([wasClean]))
    FakeSocket.last!.onclose!({ wasClean: false, code: 1006, reason: '' })
    expect(seen).toEqual([[false, 1006, ''], [false]])
  })

  it('sends an input only on an open socket: false while opening, closing or closed', () => {
    const socket = FakeSocket.last!
    expect(client.dispatchInput(input)).toBe(false)
    socket.readyState = 1
    expect(client.dispatchInput(input)).toBe(true)
    socket.readyState = 2
    expect(client.dispatchInput(input)).toBe(false)
    socket.readyState = 3
    expect(client.dispatchInput(input)).toBe(false)
    expect(socket.sent.length).toBe(1)
    expect(client.connected).toBe(false)
  })

  it('sends nothing without a socket', () => {
    const idle = new GraphClient('h:8000', 'other')
    expect(idle.dispatchInput(input)).toBe(false)
    expect(idle.connected).toBe(false)
  })
})
