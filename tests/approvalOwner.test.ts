import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApprovalOwner, APPROVAL_LIMITS, IN_APP_APPROVAL_TTL } from '../src/approvalOwner'
import { createMockValleyApi } from './mock'
import en from '../locales/en.json'

const owners: ReturnType<typeof createApprovalOwner>[] = []
function fixture() {
  const mock = createMockValleyApi()
  const ports = { active: () => true, audit: vi.fn() }
  const owner = createApprovalOwner(mock.api, ports)
  owners.push(owner)
  return { ...mock, owner, ports }
}
afterEach(async () => { await Promise.allSettled(owners.splice(0).map(owner => owner.dispose())); vi.useRealTimers(); vi.restoreAllMocks() })

describe('Assistant approval ownership', () => {
  it('asks nobody itself: it offers no request, card or channel answer', () => {
    const f = fixture()
    expect(Object.keys(f.owner).sort()).toEqual(['active', 'consumeToken', 'dispose', 'drain', 'mintToken', 'pause', 'recover', 'resume'])
  })

  it('clears a pending channel approval left by an older release, audits it as expired, and sends no buttons', async () => {
    const f = fixture()
    f.pendingApprovals.set('r-old', { requestId: 'r-old', channelId: 'telegram', chatRef: 'forest', chatId: 'meadow', actionLabel: 'Write note', createdAt: 1, expiresAt: 2 })
    await f.owner.recover()
    expect(f.pendingApprovals.size).toBe(0)
    expect(f.ports.audit).toHaveBeenCalledWith(expect.objectContaining({ decision: 'expired', channelId: 'telegram', chatId: 'meadow' }))
    expect(f.driverCalls.some(call => call.method === 'sendButtons')).toBe(false)
  })

  it('keeps a legacy record whose removal failed, pauses, and clears it on the next drain', async () => {
    const f = fixture()
    f.pendingApprovals.set('r-old', { requestId: 'r-old', channelId: 'telegram', chatRef: 'forest', chatId: 'meadow', actionLabel: 'Write note', createdAt: 1, expiresAt: 2 })
    const clear = f.api.assistant.removePending
    vi.spyOn(f.api.assistant, 'removePending').mockResolvedValue({ ok: false, error: 'Save failed' })
    await expect(f.owner.recover()).rejects.toThrow(en['assistant.guard.persistenceFailed'])
    expect(f.owner.active()).toBe(false)
    await expect(f.owner.drain()).rejects.toThrow(en['assistant.guard.persistenceFailed'])
    expect(f.pendingApprovals.size).toBe(1)
    vi.mocked(f.api.assistant.removePending).mockImplementation(clear)
    await f.owner.drain()
    expect(f.pendingApprovals.size).toBe(0)
  })

  it('keeps tokens one-use, exactly bound, expiring, and revoked by run/session cancellation', async () => {
    vi.useFakeTimers()
    const f = fixture(), run = new AbortController()
    const token = f.owner.mintToken('preview-a', run.signal)
    expect(f.owner.consumeToken(token, 'preview-b')).toBe(false)
    expect(f.owner.consumeToken(token)).toBe(false)
    expect(f.owner.consumeToken(token, 'preview-a')).toBe(true)
    expect(f.owner.consumeToken(token, 'preview-a')).toBe(false)
    const cancelled = f.owner.mintToken('preview-a', run.signal)
    run.abort()
    expect(f.owner.consumeToken(cancelled, 'preview-a')).toBe(false)
    const expired = f.owner.mintToken('preview-a')
    vi.setSystemTime(Date.now() + IN_APP_APPROVAL_TTL)
    expect(f.owner.consumeToken(expired, 'preview-a')).toBe(false)
    const paused = f.owner.mintToken('preview-a')
    f.owner.pause()
    expect(f.owner.consumeToken(paused, 'preview-a')).toBe(false)
    expect(() => f.owner.mintToken()).toThrow(en['assistant.guard.inactive'])
    f.owner.resume()
    const ended = f.owner.mintToken('preview-a')
    await f.owner.dispose()
    expect(f.owner.consumeToken(ended, 'preview-a')).toBe(false)
  })

  it('caps retained tokens and releases capacity only through consumption or expiry', async () => {
    vi.useFakeTimers()
    const f = fixture()
    const tokens = Array.from({ length: APPROVAL_LIMITS.tokens }, () => f.owner.mintToken('bound'))
    expect(() => f.owner.mintToken()).toThrow(en['assistant.guard.queueFull'])
    expect(f.owner.consumeToken(tokens[0], 'wrong')).toBe(false)
    expect(() => f.owner.mintToken()).toThrow(en['assistant.guard.queueFull'])
    expect(f.owner.consumeToken(tokens[0], 'bound')).toBe(true)
    expect(f.owner.mintToken()).toBeTruthy()
    await vi.advanceTimersByTimeAsync(IN_APP_APPROVAL_TTL)
    expect(f.owner.mintToken()).toBeTruthy()
  })

  it('bounds token bindings', () => {
    const f = fixture()
    expect(() => f.owner.mintToken('x'.repeat(4097))).toThrow(en['assistant.guard.requestTooLarge'])
  })

  it('revokes old tokens across a realm A-to-B-to-A transition', () => {
    const f = fixture(), start = f.api.getState().realm
    const token = f.owner.mintToken('bound')
    f.emitState({ realm: { path: '/fixtures/other', name: 'other', displayName: 'Other' } })
    f.emitState({ realm: start })
    f.owner.resume()
    expect(f.owner.consumeToken(token, 'bound')).toBe(false)
    expect(() => f.owner.mintToken()).toThrow(en['assistant.guard.inactive'])
  })
})
