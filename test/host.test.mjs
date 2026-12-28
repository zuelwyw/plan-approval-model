import test from 'node:test'
import assert from 'node:assert/strict'

import { apply, inject } from '../index.js'

const OWNER = Object.freeze({ principal: Object.freeze({ kind: 'owner' }) })
const READER = Object.freeze({ principal: Object.freeze({ kind: 'reader' }) })
const SIGNAL = new AbortController().signal
const CHANNEL = '/plan-approval-model'

function makeFixture() {
  const disposers = []
  const calls = []
  const events = []
  const warnings = []
  let rpcHandler
  let questionHook
  let questionOptions
  let failSwitch = false
  let selectModelImpl = async (request) => {
    calls.push(request)
    if (failSwitch) throw new Error('model unavailable')
  }
  const agents = new Map([['s1', { id: 's1' }]])

  const ctx = {
    logger: { warn: (message) => { warnings.push(String(message)) } },
    effect: (fn) => {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    on: (event, handler, options) => {
      assert.equal(event, 'user-questions/request')
      questionHook = handler
      questionOptions = options
      return () => {}
    },
    connection: {
      rpc: {
        handle: (channel, handler) => {
          assert.equal(channel, CHANNEL)
          rpcHandler = handler
          return () => Promise.resolve()
        },
      },
    },
    get: (key) => key === 'agents' ? { get: (id) => agents.get(id) } : undefined,
    sessionController: {
      selectModel: (request) => selectModelImpl(request),
    },
  }

  apply(ctx)
  return {
    calls,
    events,
    warnings,
    dispose: () => { for (const disposer of disposers) { void disposer() } },
    setFailSwitch: (value) => { failSwitch = value },
    setSelectModel: (impl) => { selectModelImpl = impl },
    rpc: (endpoint, payload, peer = OWNER) => rpcHandler(endpoint, payload, SIGNAL, peer),
    ask: (request, next) => questionHook(request, next),
    hookPrepend: () => questionOptions?.prepend === true,
  }
}

const reviewRequest = (callId = 'c1', questionId = 'plan-review') => ({
  agent: { session: { id: 's1' } },
  questions: [{
    id: questionId,
    intent: { kind: 'plan-review', approve: 'Approve', callId },
  }],
})

const approveAnswer = (questionId = 'plan-review') => ({
  answers: [{ id: questionId, selected: ['Approve'] }],
})

test('Host half requires its connection and session-controller services', () => {
  assert.deepEqual(inject, ['connection', 'sessionController'])
})

test('prepends the answer hook and registers a private RPC channel', async () => {
  const fixture = makeFixture()
  assert.equal(fixture.hookPrepend(), true)
  const stored = await fixture.rpc('set', {
    sessionId: 's1',
    callId: 'c1',
    selection: { provider: 'p', model: 'm' },
  })
  assert.deepEqual(stored, { ok: true, value: { stored: true } })
})

test('approval switches the model before the hook returns the answer', async () => {
  const fixture = makeFixture()
  await fixture.rpc('set', {
    sessionId: 's1',
    callId: 'c1',
    selection: { provider: 'p', model: 'm', reasoningEffort: 'high' },
  })

  let releaseSelect
  const gate = new Promise((resolve) => { releaseSelect = resolve })
  fixture.setSelectModel(async (request) => {
    fixture.calls.push(request)
    fixture.events.push('select-start')
    await gate
    fixture.events.push('select-end')
  })

  const answer = approveAnswer()
  const pending = fixture.ask(reviewRequest(), async () => {
    fixture.events.push('next-settled')
    return answer
  })

  await new Promise((resolve) => { setImmediate(resolve) })
  assert.deepEqual(fixture.events, ['next-settled', 'select-start'])
  let settled = false
  void pending.then(() => { settled = true })
  await new Promise((resolve) => { setImmediate(resolve) })
  assert.equal(settled, false, 'the answer hook must await the model switch')

  releaseSelect()
  const result = await pending
  assert.equal(result, answer)
  assert.deepEqual(fixture.events, ['next-settled', 'select-start', 'select-end'])
  assert.deepEqual(fixture.calls, [{
    sessionId: 's1',
    provider: 'p',
    model: 'm',
    reasoningEffort: 'high',
  }])
})

test('a non-approve answer clears the pending choice and never switches', async () => {
  const fixture = makeFixture()
  await fixture.rpc('set', {
    sessionId: 's1',
    callId: 'c1',
    selection: { provider: 'p', model: 'm' },
  })

  const keepPlanning = { answers: [{ id: 'plan-review', selected: ['Keep planning'] }] }
  await fixture.ask(reviewRequest(), async () => keepPlanning)
  assert.equal(fixture.calls.length, 0)

  // The cleared key cannot switch a later approval for the same call.
  await fixture.ask(reviewRequest(), async () => approveAnswer())
  assert.equal(fixture.calls.length, 0)
})

test('custom feedback with the approve label is not an approval', async () => {
  const fixture = makeFixture()
  await fixture.rpc('set', {
    sessionId: 's1',
    callId: 'c1',
    selection: { provider: 'p', model: 'm' },
  })
  const custom = { answers: [{ id: 'plan-review', selected: ['Approve'], custom: 'change this' }] }
  const result = await fixture.ask(reviewRequest(), async () => custom)
  assert.equal(result, custom)
  assert.equal(fixture.calls.length, 0)
})

test('rejected or dismissed review clears the pending choice and rethrows', async () => {
  const fixture = makeFixture()
  await fixture.rpc('set', {
    sessionId: 's1',
    callId: 'c1',
    selection: { provider: 'p', model: 'm' },
  })
  const cancelled = new Error('ASK_CANCELLED')
  await assert.rejects(
    fixture.ask(reviewRequest(), async () => { throw cancelled }),
    (error) => error === cancelled,
  )
  assert.equal(fixture.calls.length, 0)
  await fixture.ask(reviewRequest(), async () => approveAnswer())
  assert.equal(fixture.calls.length, 0)
})

test('clear endpoint removes the pending choice', async () => {
  const fixture = makeFixture()
  await fixture.rpc('set', {
    sessionId: 's1',
    callId: 'c1',
    selection: { provider: 'p', model: 'm' },
  })
  const cleared = await fixture.rpc('clear', { sessionId: 's1', callId: 'c1' })
  assert.deepEqual(cleared, { ok: true, value: { cleared: true } })
  await fixture.ask(reviewRequest(), async () => approveAnswer())
  assert.equal(fixture.calls.length, 0)
})

test('RPC rejects non-owner peers, invalid payloads, unknown endpoints, and unknown sessions', async () => {
  const fixture = makeFixture()
  assert.equal((await fixture.rpc('set', {}, READER)).ok, false)
  assert.equal((await fixture.rpc('set', {}, OWNER)).ok, false)
  assert.equal((await fixture.rpc('set', {
    sessionId: 's1',
    callId: 'c1',
    selection: { provider: '', model: 'm' },
  })).ok, false)
  assert.equal((await fixture.rpc('set', {
    sessionId: 'missing',
    callId: 'c1',
    selection: { provider: 'p', model: 'm' },
  })).ok, false)
  assert.equal((await fixture.rpc('other', { sessionId: 's1', callId: 'c1' })).ok, false)
})

test('a failed switch still returns the approval answer and logs a warning', async () => {
  const fixture = makeFixture()
  fixture.setFailSwitch(true)
  await fixture.rpc('set', {
    sessionId: 's1',
    callId: 'c1',
    selection: { provider: 'p', model: 'm' },
  })
  const answer = approveAnswer()
  const result = await fixture.ask(reviewRequest(), async () => answer)
  assert.equal(result, answer)
  assert.equal(fixture.calls.length, 1)
  assert.equal(fixture.warnings.length, 1)
  assert.match(fixture.warnings[0], /failed to switch the execution model/)
})

test('requests without a plan-review call identity pass through untouched', async () => {
  const fixture = makeFixture()
  await fixture.rpc('set', {
    sessionId: 's1',
    callId: 'c1',
    selection: { provider: 'p', model: 'm' },
  })
  const answer = approveAnswer()
  const noCallId = { agent: { session: { id: 's1' } }, questions: [{ id: 'plan-review', intent: { kind: 'plan-review', approve: 'Approve' } }] }
  const result = await fixture.ask(noCallId, async () => answer)
  assert.equal(result, answer)
  assert.equal(fixture.calls.length, 0)

  const notReview = { agent: { session: { id: 's1' } }, questions: [{ id: 'q', intent: { kind: 'approval', approve: 'Yes', reject: 'No' } }] }
  await fixture.ask(notReview, async () => answer)
  assert.equal(fixture.calls.length, 0)
})

test('cleanup clears pending selections', async () => {
  const fixture = makeFixture()
  await fixture.rpc('set', {
    sessionId: 's1',
    callId: 'c1',
    selection: { provider: 'p', model: 'm' },
  })
  fixture.dispose()
  await fixture.ask(reviewRequest(), async () => approveAnswer())
  assert.equal(fixture.calls.length, 0)
})
