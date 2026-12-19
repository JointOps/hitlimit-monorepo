import { ScenarioConfig } from './types.js'

function generateIPs(count: number): string[] {
  const ips = new Array<string>(count)
  for (let i = 0; i < count; i++) {
    ips[i] = `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`
  }
  return ips
}

export const scenarios: ScenarioConfig[] = [
  {
    name: 'single-ip',
    description: 'Single IP, best cache locality',
    keys: ['192.168.1.1']
  },
  {
    name: 'multi-ip-1k',
    description: '1,000 unique IPs, typical API',
    keys: generateIPs(1000)
  },
  {
    name: 'multi-ip-10k',
    description: '10,000 unique IPs, high traffic',
    keys: generateIPs(10000)
  }
]

// Run only by benchmarks that provide `blocked` (a limiter with a limit of 1).
// Every key is taken over its limit before timing starts, so this measures the
// rejection path: the 429 response, its body and Retry-After, or the thrown error.
export const blockedScenario: ScenarioConfig = {
  name: 'blocked-1k',
  description: '1,000 IPs, every request over the limit',
  keys: generateIPs(1000)
}

// Run only by benchmarks that provide `customKey`: the limiter is keyed by a
// user-supplied function reading an API key header, not the default client IP.
export const customKeyScenario: ScenarioConfig = {
  name: 'custom-key-10k',
  description: '10,000 clients keyed by an API-key header',
  keys: generateIPs(10000)
}
