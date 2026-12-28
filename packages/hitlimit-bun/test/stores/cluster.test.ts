import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { describeClusterStore, startApp } from './cluster.suite.js'

const app = fileURLToPath(new URL('../fixtures/cluster/app.ts', import.meta.url))

describeClusterStore({ describe, it, expect, beforeAll, afterAll }, "clusterStore (Bun's cluster)", env => startApp(process.execPath, [app], env))
