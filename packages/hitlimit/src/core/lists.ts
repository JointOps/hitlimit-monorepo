import type { HitLimitOptions, ListOption, ResolvedConfig } from '@joint-ops/hitlimit-types'
import { ConfigError } from '@joint-ops/hitlimit-types'
import { addressWords } from './client-ip.js'

// allowList and blockList, compiled once at start-up. Single addresses are looked up in a
// set, ranges are compared bit by bit. IPv4 is two 16-bit words, IPv6 eight, so an IPv4
// range never matches an IPv6 client or the other way round.

interface Range { words: number[]; bits: number }

interface CompiledList {
  /** Null for a function list */
  keys: Set<string> | null
  addresses: Set<string>
  ranges: Range[]
  fn: ((req: any, key: string) => boolean | Promise<boolean>) | null
}

const show = (value: unknown) => typeof value === 'string' ? `'${value}'` : String(value)
const looksLikeAddress = (text: string) => /^\d+(\.\d+)+$/.test(text) || /^[0-9a-f.]*:[0-9a-f:.]*$/i.test(text)

function compile(name: 'allowList' | 'blockList', option: ListOption | undefined): CompiledList | null {
  if (option === undefined) return null
  if (typeof option === 'function') return { keys: null, addresses: new Set(), ranges: [], fn: option }
  if (!Array.isArray(option)) {
    throw new ConfigError(`${name} must be an array of addresses, ranges and keys, or a function (req, key) => boolean (got ${show(option)})`)
  }
  const list: CompiledList = { keys: new Set(), addresses: new Set(), ranges: [], fn: null }
  option.forEach((entry: unknown, i: number) => {
    const wrong = (why: string): never => { throw new ConfigError(`${name}[${i}] ${why} (got ${show(entry)})`) }
    if (typeof entry !== 'string' || entry === '') return wrong('must be a non-empty string: an IP address, a range like 10.0.0.0/8, or a key')
    const slash = entry.lastIndexOf('/')
    if (slash === -1) {
      const words = addressWords(entry)
      if (words !== null) list.addresses.add(words.join())
      else if (/^\d+(\.\d+){3}$/.test(entry)) wrong('is not an IP address')
      else list.keys!.add(entry)
      return
    }
    const address = entry.slice(0, slash)
    const length = entry.slice(slash + 1)
    const words = addressWords(address)
    if (words === null) {
      if (looksLikeAddress(address) && /^\d+$/.test(length)) wrong('is not a valid address range')
      list.keys!.add(entry)
      return
    }
    const max = words.length * 16
    if (!/^\d{1,3}$/.test(length) || Number(length) > max) wrong(`needs a prefix length from 0 to ${max} after the slash`)
    list.ranges.push({ words, bits: Number(length) })
  })
  return list
}

function inRange(words: number[], range: Range): boolean {
  if (words.length !== range.words.length) return false
  let bits = range.bits
  for (let i = 0; bits > 0; i++, bits -= 16) {
    const shift = bits >= 16 ? 0 : 16 - bits
    if (words[i] >> shift !== range.words[i] >> shift) return false
  }
  return true
}

function matches(list: CompiledList, words: number[] | null, key: string): boolean {
  if (list.keys!.has(key)) return true
  if (words === null) return false
  if (list.addresses.size > 0 && list.addresses.has(words.join())) return true
  for (const range of list.ranges) if (inRange(words, range)) return true
  return false
}

const needsAddress = (list: CompiledList | null) => list !== null && (list.addresses.size > 0 || list.ranges.length > 0)

/** True when the option holds an IP address or a range (so the client address decides). */
export function listsNeedAddress(options: Pick<HitLimitOptions<any>, 'allowList' | 'blockList'>): boolean {
  return needsAddress(compile('allowList', options.allowList)) || needsAddress(compile('blockList', options.blockList))
}

/** `allowList`, `blockList` and `blockResponse`, checked. Null when neither list is set. */
export function resolveLists<TRequest>(
  options: HitLimitOptions<TRequest>,
  clientAddress: (req: TRequest) => string | undefined
): NonNullable<ResolvedConfig<TRequest>['lists']> | null {
  const allow = compile('allowList', options.allowList)
  const block = compile('blockList', options.blockList)
  const response = options.blockResponse
  if (response !== undefined) {
    if (block === null) throw new ConfigError('blockResponse only applies with blockList. Add blockList, or remove blockResponse.')
    if (response === null || typeof response !== 'object') throw new ConfigError(`blockResponse must be an object like { status: 403, body: { ... } } (got ${show(response)})`)
    const status = response.status
    if (status !== undefined && !(Number.isInteger(status) && status >= 400 && status <= 599)) {
      throw new ConfigError(`blockResponse.status must be a whole number from 400 to 599 (got ${show(status)})`)
    }
  }
  if (allow === null && block === null) return null
  const readsAddress = needsAddress(allow) || needsAddress(block)
  const on = (list: CompiledList | null, req: TRequest, words: number[] | null, key: string) =>
    list === null ? false : list.fn !== null ? list.fn(req, key) : matches(list, words, key)

  return {
    async match(req, key) {
      const words = readsAddress ? addressWords(clientAddress(req) ?? '') : null
      // Blocked wins, so it is asked first
      if (await on(block, req, words, key)) return 'block'
      return await on(allow, req, words, key) ? 'allow' : null
    },
    matchKey(key) {
      const words = readsAddress ? addressWords(key) : null
      if (block !== null && block.fn === null && matches(block, words, key)) return 'block'
      return allow !== null && allow.fn === null && matches(allow, words, key) ? 'allow' : null
    },
    status: response?.status ?? 403,
    body: response?.body ?? { hitlimit: true, message: 'Forbidden' }
  }
}
