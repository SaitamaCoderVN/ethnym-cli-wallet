import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { confirmWithTouchId, touchIdReason } from '../src/lib/agent/confirm'
import { readPassword } from '../src/lib/password'
import { setConfirmPrefs } from '../src/lib/settings-store'
import { signsWithoutPassword } from '../src/lib/signer'
import { setTouchIdBackend, TOUCHID_RESULT as R, type TouchIdBackend, touchIdAgree, touchIdApprove, touchIdStatus } from '../src/lib/touchid'
import { hasTouchIdLink, linkTouchId, listTouchIdLinks, passwordFromTouchId, unlinkTouchId } from '../src/lib/touchid-link'
import { addAccount, importSecretWallet, resolveWallet } from '../src/lib/wallets'
import { ANVIL_PHRASE, useTempHome } from './helpers'

useTempHome()

const P256 = { name: 'ECDH', namedCurve: 'P-256' } as const
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')

/**
 * A stand-in Secure Enclave with real P-256 key agreement. The test decides
 * what the person at the Mac does: a result code, or 'never' to leave the
 * prompt open until it's cancelled.
 */
class FakeEnclave implements TouchIdBackend {
  bits = 1 | 2 | 4 | 8
  answer: number | 'never' = R.OK
  reasons: string[] = []
  cancelled = 0
  private keys = new Map<string, CryptoKey>()
  private jobs = new Map<number, { result: number; output?: Uint8Array }>()
  private next = 1

  capabilities() {
    return this.bits
  }
  async createKey() {
    const pair = (await crypto.subtle.generateKey(P256, false, ['deriveBits'])) as CryptoKeyPair
    const handle = crypto.getRandomValues(new Uint8Array(48))
    this.keys.set(hex(handle), pair.privateKey)
    return { code: R.OK, handle, publicKey: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)) }
  }
  startAgree(handle: Uint8Array, peer: Uint8Array, _allowPassword: boolean, reason: string) {
    const key = this.keys.get(hex(handle))
    if (!key) return R.KEY_INVALID
    const id = this.start(reason)
    const job = this.jobs.get(id)!
    if (this.answer === 'never') return id
    const answer = this.answer
    void crypto.subtle
      .importKey('raw', peer as Uint8Array<ArrayBuffer>, P256, false, [])
      .then((pub) => crypto.subtle.deriveBits({ name: 'ECDH', public: pub }, key, 256))
      .then((bits) => {
        job.output = new Uint8Array(bits)
        job.result = answer
      })
    return id
  }
  startApprove(reason: string) {
    const id = this.start(reason)
    if (this.answer !== 'never') this.jobs.get(id)!.result = this.answer
    return id
  }
  poll(id: number, out: Uint8Array) {
    const job = this.jobs.get(id)
    if (!job) return R.BAD_INPUT
    if (job.result === R.PENDING) return R.PENDING
    this.jobs.delete(id)
    if (job.result === R.OK && job.output) out.set(job.output)
    return job.result
  }
  cancel(id: number) {
    const job = this.jobs.get(id)
    this.cancelled++
    if (job?.result === R.PENDING) job.result = R.TIMED_OUT
  }
  /** Fingerprints changed, or the link came from another Mac: the old handles stop working. */
  forgetKeys() {
    this.keys.clear()
  }
  private start(reason: string) {
    const id = this.next++
    this.reasons.push(reason)
    this.jobs.set(id, { result: R.PENDING })
    return id
  }
}

let enclave: FakeEnclave
beforeEach(() => {
  enclave = new FakeEnclave()
  setTouchIdBackend(enclave)
})
afterAll(() => setTouchIdBackend(undefined))

async function anvil() {
  await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'pw' })
  return (await resolveWallet()).wallet
}

describe('Touch ID status', () => {
  test('reads what the Mac can do', async () => {
    expect(await touchIdStatus()).toEqual({ available: true, secureEnclave: true, touchId: 'ready', deviceOwner: true })
    enclave.bits = 1 | 4 | 32 | 8
    expect(await touchIdStatus()).toMatchObject({ available: false, touchId: 'not-enrolled', reason: expect.stringContaining('No fingerprints') })
    enclave.bits = 1 | 4 | 16
    expect(await touchIdStatus()).toMatchObject({ available: false, touchId: 'locked' })
    enclave.bits = 1 | 4 | 8
    expect(await touchIdStatus()).toMatchObject({ available: false, touchId: 'unavailable', reason: expect.stringContaining('lid') })
    enclave.bits = 2 | 4
    expect(await touchIdStatus()).toMatchObject({ available: false, secureEnclave: false, reason: 'This Mac has no Secure Enclave' })
  })
})

describe('Touch ID links', () => {
  test('linking checks the password, asks for a finger once, and then a finger opens every account', async () => {
    const wallet = await anvil()
    await expect(linkTouchId(wallet, 'wrong')).rejects.toMatchObject({ code: 'WRONG_PASSWORD' })
    expect(enclave.reasons).toEqual([])

    const link = await linkTouchId(wallet, 'pw')
    expect(link).toMatchObject({ label: 'Anvil', address: wallet.address, allowMacPassword: false })
    expect(enclave.reasons).toEqual(['link Anvil to Touch ID'])
    expect(await listTouchIdLinks()).toHaveLength(1)
    expect(await hasTouchIdLink(wallet)).toBe(true)

    expect(await passwordFromTouchId(wallet)).toBe('pw')
    expect(enclave.reasons.at(-1)).toBe('unlock Anvil')
    const second = await addAccount(wallet, 'pw')
    expect(await passwordFromTouchId((await resolveWallet(second.address)).wallet)).toBe('pw')
    // Agents get it without a prompt or ETHNYM_PASSWORD, and the UI skips the password field.
    expect(await readPassword({}, 'Anvil', wallet)).toBe('pw')
    expect(await signsWithoutPassword(wallet)).toBe(true)

    expect(await unlinkTouchId(wallet)).toBe(true)
    expect(await passwordFromTouchId(wallet)).toBeUndefined()
    expect(await signsWithoutPassword(wallet)).toBe(false)
  })

  test('the links file holds no password', async () => {
    await importSecretWallet({ secret: ANVIL_PHRASE, name: 'Anvil', password: 'correct horse battery staple' })
    const { wallet } = await resolveWallet()
    await linkTouchId(wallet, 'correct horse battery staple')
    const file = readFileSync(join(process.env.ETHNYM_HOME!, 'touchid-links.json'), 'utf8')
    expect(file).not.toContain('correct horse')
    expect(JSON.parse(file)[0]).toMatchObject({ keystore: expect.any(String), key: expect.any(String), peer: expect.any(String), allowMacPassword: false })
  })

  test('cancelling Touch ID: agents get a coded error, never a hang', async () => {
    const wallet = await anvil()
    await linkTouchId(wallet, 'pw')
    enclave.answer = R.CANCELLED
    await expect(passwordFromTouchId(wallet)).rejects.toMatchObject({ code: 'TOUCHID_CANCELLED' })
    await expect(readPassword({}, 'Anvil', wallet)).rejects.toMatchObject({ code: 'TOUCHID_CANCELLED' })
    enclave.answer = R.FAILED
    await expect(readPassword({}, 'Anvil', wallet)).rejects.toMatchObject({ code: 'TOUCHID_CANCELLED', message: expect.stringContaining('recognize') })
    enclave.answer = R.NOT_INTERACTIVE
    await expect(readPassword({}, 'Anvil', wallet)).rejects.toMatchObject({ code: 'TOUCHID_UNAVAILABLE', hint: expect.stringContaining('SSH') })
    expect(enclave.reasons).toHaveLength(5)
    // A password file still comes first: no prompt.
    const file = join(process.env.ETHNYM_HOME!, '..', 'password.txt')
    writeFileSync(file, 'pw\n')
    expect(await readPassword({ passwordFile: file }, 'Anvil', wallet)).toBe('pw')
    expect(enclave.reasons).toHaveLength(5)
  })

  test('a prompt nobody answers is closed and times out', async () => {
    const wallet = await anvil()
    await linkTouchId(wallet, 'pw')
    enclave.answer = 'never'
    const link = JSON.parse(readFileSync(join(process.env.ETHNYM_HOME!, 'touchid-links.json'), 'utf8'))[0]
    const started = Date.now()
    await expect(
      touchIdAgree(Buffer.from(link.key, 'base64'), Buffer.from(link.peer, 'base64'), { allowPassword: false, reason: 'unlock Anvil', timeoutMs: 120 }),
    ).rejects.toMatchObject({ code: 'TOUCHID_TIMEOUT' })
    expect(enclave.cancelled).toBe(1)
    expect(Date.now() - started).toBeLessThan(2000)
  })

  test('changed fingerprints or another Mac: the link says it is broken', async () => {
    const wallet = await anvil()
    await linkTouchId(wallet, 'pw')
    enclave.forgetKeys()
    await expect(passwordFromTouchId(wallet)).rejects.toMatchObject({ code: 'TOUCHID_LINK_BROKEN', hint: expect.stringContaining('ethnym touchid link') })
  })

  test("linking needs Touch ID ready, unless the Mac's password may stand in", async () => {
    const wallet = await anvil()
    enclave.bits = 1 | 4 | 8
    await expect(linkTouchId(wallet, 'pw')).rejects.toMatchObject({ code: 'TOUCHID_UNAVAILABLE' })
    expect(await linkTouchId(wallet, 'pw', { allowMacPassword: true })).toMatchObject({ allowMacPassword: true })
  })

  test('without the library, Touch ID is unavailable and unlinked wallets are untouched', async () => {
    setTouchIdBackend(Promise.resolve(undefined) as never)
    const wallet = await anvil()
    expect(await passwordFromTouchId(wallet)).toBeUndefined()
    await expect(readPassword({}, 'Anvil', wallet)).rejects.toMatchObject({ code: 'PASSWORD_REQUIRED' })
  })
})

describe('Touch ID approvals in the ethnym agent', () => {
  const lines = ['From: Anvil', '       0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266', 'Send 0.001 ETH', 'To: 0x70997970C51812dc3A010C7d01b50e0d17dc79C8']

  test('the prompt says what is signed, with full addresses', async () => {
    const reason = touchIdReason(lines)
    expect(reason.split('\n')[0]).toBe('sign this transaction')
    expect(reason).toContain('0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266')
    expect(reason).toContain('To: 0x70997970C51812dc3A010C7d01b50e0d17dc79C8')
  })

  test('a finger signs, cancel denies, silence times out', async () => {
    expect(await confirmWithTouchId(lines)).toBe('sign')
    expect(enclave.reasons[0]).toBe(touchIdReason(lines))
    enclave.answer = R.CANCELLED
    expect(await confirmWithTouchId(lines)).toBe('deny')
    enclave.answer = R.FAILED
    expect(await confirmWithTouchId(lines)).toBe('deny')
    enclave.answer = 'never'
    expect(await touchIdApprove('sign this transaction', { timeoutMs: 100 })).toBe('timeout')
    enclave.answer = R.LOCKED_OUT
    await expect(confirmWithTouchId(lines)).rejects.toMatchObject({ code: 'TOUCHID_UNAVAILABLE' })
  })

  test('the touchid style is macOS only', async () => {
    if (process.platform === 'darwin') {
      expect(await setConfirmPrefs({ style: 'touchid' })).toMatchObject({ style: 'touchid' })
    } else {
      await expect(setConfirmPrefs({ style: 'touchid' })).rejects.toMatchObject({ code: 'TOUCHID_UNAVAILABLE' })
    }
  })
})

// The real library, when it's built (macOS: `bun run build:native`, as CI does).
// It only reads capabilities: nothing here shows a prompt or makes a key.
const library = join(import.meta.dir, '../native/macos/build/libethnym_touchid.dylib')
test.if(process.platform === 'darwin' && existsSync(library))('the native library loads and answers', async () => {
  const { loadTouchIdLibrary } = await import('../src/lib/touchid-native')
  const native = loadTouchIdLibrary()
  expect(native).toBeDefined()
  const bits = native!.capabilities()
  expect(bits).toBeGreaterThanOrEqual(0)
  expect(bits).toBeLessThan(64)
  // An unknown job is bad input, not a crash.
  expect(native!.poll(987654, new Uint8Array(32))).toBe(R.BAD_INPUT)
  native!.cancel(987654)
  // A handle that isn't a Secure Enclave key is refused before any prompt.
  expect(native!.startAgree(new Uint8Array(64), new Uint8Array(65), false, 'x')).toBeLessThan(0)
})
