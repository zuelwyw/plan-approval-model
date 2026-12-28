/**
 * Host half for plan-approval-model.
 *
 * The Client picker records the model chosen for one exact plan-review card
 * through this plugin's own authenticated Connection RPC channel. When the
 * plan review is approved, this Host half switches the Session model through
 * the same public `sessionController.selectModel` entry the official model
 * selector uses, strictly before the approval answer returns to
 * `exit_plan_mode`. DSH then delivers its ordinary execution tool result and
 * `plan:status` update to the new model; this plugin injects no instruction
 * of its own.
 */

export const name = 'plan-approval-model'
export const inject = ['connection', 'sessionController']

const CHANNEL = '/plan-approval-model'
const KEY_SEP = '\u0000'

function keyOf(sessionId, callId) {
  return String(sessionId) + KEY_SEP + String(callId)
}

function failure(code, message) {
  return { ok: false, error: { code, message, details: {} } }
}

function success(value) {
  return { ok: true, value }
}

function parseSelection(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const provider = raw.provider
  const model = raw.model
  const reasoningEffort = raw.reasoningEffort
  if (typeof provider !== 'string' || provider === '') return undefined
  if (typeof model !== 'string' || model === '') return undefined
  if (reasoningEffort !== undefined && (typeof reasoningEffort !== 'string' || reasoningEffort === '')) {
    return undefined
  }
  return reasoningEffort === undefined ? { provider, model } : { provider, model, reasoningEffort }
}

function parsePayload(payload) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return undefined
  const sessionId = payload.sessionId
  const callId = payload.callId
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  if (typeof callId !== 'string' || callId === '') return undefined
  return { sessionId, callId, selection: parseSelection(payload.selection) }
}

function planReviewOf(request) {
  const questions = request?.questions
  if (!Array.isArray(questions) || questions.length !== 1) return undefined
  const question = questions[0]
  const intent = question?.intent
  if (intent?.kind !== 'plan-review') return undefined
  if (typeof question.id !== 'string' || question.id === '') return undefined
  if (typeof intent.approve !== 'string' || intent.approve === '') return undefined
  if (typeof intent.callId !== 'string' || intent.callId === '') return undefined
  return { questionId: question.id, approve: intent.approve, callId: intent.callId }
}

function isApproved(answer, review) {
  if (answer === null || typeof answer !== 'object' || !Array.isArray(answer.answers)) return false
  const items = answer.answers.filter(item => item !== null && typeof item === 'object' && item.id === review.questionId)
  if (items.length !== 1) return false
  const item = items[0]
  return Array.isArray(item.selected)
    && item.selected.length === 1
    && item.selected[0] === review.approve
    && item.custom === undefined
}

export function apply(ctx) {
  // Selection chosen in the approval card, keyed by the exact review call so
  // a stale card or another session can never apply it. Cleared after any
  // settled review answer and on plugin unload.
  const pending = new Map()

  const rpcHandler = async (endpoint, payload, _signal, peer) => {
    if (peer?.principal?.kind !== 'owner') {
      return failure('permission-denied', 'only the owner may choose the execution model')
    }
    if (endpoint !== 'set' && endpoint !== 'clear') {
      return failure('unknown-endpoint', `unknown endpoint: ${String(endpoint)}`)
    }
    const parsed = parsePayload(payload)
    if (parsed === undefined) {
      return failure('invalid-payload', 'sessionId and callId must be non-empty strings')
    }
    const { sessionId, callId, selection } = parsed
    if (endpoint === 'set') {
      if (selection === undefined) {
        return failure('invalid-selection', 'selection must carry non-empty provider and model strings')
      }
      const agent = ctx.get('agents')?.get(sessionId)
      if (agent === undefined) {
        return failure('session-not-found', `session ${JSON.stringify(sessionId)} is not active`)
      }
      pending.set(keyOf(sessionId, callId), selection)
      return success({ stored: true })
    }
    pending.delete(keyOf(sessionId, callId))
    return success({ cleared: true })
  }

  const reviewAnswerHook = async (request, next) => {
    const review = planReviewOf(request)
    const agent = request?.agent
    if (review === undefined || agent === undefined || typeof agent.session?.id !== 'string') {
      return next()
    }
    const sessionId = agent.session.id
    const key = keyOf(sessionId, review.callId)
    let answer
    try {
      answer = await next()
    } catch (error) {
      pending.delete(key)
      throw error
    }
    if (!isApproved(answer, review)) {
      pending.delete(key)
      return answer
    }
    const selection = pending.get(key)
    pending.delete(key)
    if (selection !== undefined) {
      try {
        await ctx.sessionController.selectModel({
          sessionId,
          provider: selection.provider,
          model: selection.model,
          ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        ctx.logger.warn(`plan-approval-model: failed to switch the execution model: ${message}`)
      }
    }
    return answer
  }

  ctx.effect(
    () => ctx.connection.rpc.handle(CHANNEL, rpcHandler),
    'plan-approval-model: selection RPC channel',
  )
  ctx.effect(
    () => ctx.on('user-questions/request', reviewAnswerHook, { prepend: true }),
    'plan-approval-model: plan-review answer hook',
  )
  ctx.effect(() => () => { pending.clear() }, 'plan-approval-model: pending selections')
}
