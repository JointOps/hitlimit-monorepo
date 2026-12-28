/**
 * Documentation Navigation Configuration
 *
 * This file is the single place that says which runtime each docs page
 * belongs to, and it defines the two sidebar trees built from that.
 *
 *   - `pageRuntimes`        page path -> 'node' | 'bun' | 'shared'
 *   - `runtimeCounterparts` runtime-specific page -> the equivalent page in the other runtime
 *   - `nodeNavigation` / `bunNavigation`  the sidebar for each runtime
 *
 * The docs have ONE runtime mode at a time (Node.js or Bun), stored in
 * localStorage under RUNTIME_STORAGE_KEY and reflected as <html data-runtime>.
 * A shared page never changes the mode; a runtime-specific page forces it.
 * The sidebar, prev/next links, search and DocsLayout all read from here.
 */

export type Runtime = 'node' | 'bun';
export type PageRuntime = Runtime | 'shared';

export const RUNTIMES: Runtime[] = ['node', 'bun'];
export const RUNTIME_STORAGE_KEY = 'hitlimit-runtime';
export const RUNTIME_LABELS: Record<Runtime, string> = { node: 'Node.js', bun: 'Bun' };
export const RUNTIME_PACKAGES: Record<Runtime, string> = {
  node: '@joint-ops/hitlimit',
  bun: '@joint-ops/hitlimit-bun',
};

/** Where the runtime switcher lands when the current page has no counterpart */
export const DOCS_START = '/docs';

/**
 * Every docs page and the runtime it documents.
 *
 *   node    only @joint-ops/hitlimit has it (checked against that package's exports map)
 *   bun     only @joint-ops/hitlimit-bun has it
 *   shared  applies to both; runtime-specific parts inside the page are marked
 *           with data-runtime-content / data-runtime-inline
 *
 * A page missing from this table fails the build (see assertClassified below).
 */
export const pageRuntimes: Record<string, PageRuntime> = {
  // Getting started
  '/docs': 'shared',
  '/docs/installation': 'shared',
  '/docs/quick-start': 'node',
  '/docs/bun/quick-start': 'bun',
  '/docs/why-hitlimit': 'shared',
  '/docs/comparison': 'shared',
  '/docs/benchmarks': 'shared',

  // Adapters. @joint-ops/hitlimit exports ./ (Express), ./fastify, ./hono, ./nest,
  // ./node, ./koa, ./h3 and ./web. @joint-ops/hitlimit-bun exports ./ (Bun.serve),
  // ./elysia and ./hono. Hono is the only adapter both packages ship.
  '/docs/adapters/express': 'node',
  '/docs/adapters/fastify': 'node',
  '/docs/adapters/hono': 'shared',
  '/docs/adapters/nestjs': 'node',
  '/docs/adapters/node': 'node',
  '/docs/adapters/koa': 'node',
  '/docs/adapters/h3': 'node',
  '/docs/adapters/nuxt': 'node',
  '/docs/adapters/web': 'node',
  '/docs/adapters/websocket': 'shared',
  '/docs/bun/bun-serve': 'bun',
  '/docs/bun/elysia': 'bun',

  // Configuration: the options are the same in both packages
  '/docs/configuration/options': 'shared',
  '/docs/configuration/window': 'shared',
  '/docs/configuration/tiered': 'shared',
  '/docs/configuration/algorithm': 'shared',
  '/docs/configuration/limits': 'shared',
  '/docs/configuration/cost': 'shared',
  '/docs/configuration/skip-responses': 'shared',
  '/docs/configuration/queue': 'shared',
  '/docs/configuration/fallback': 'shared',
  '/docs/configuration/custom-key': 'shared',
  '/docs/configuration/custom-response': 'shared',
  '/docs/configuration/headers': 'shared',
  '/docs/configuration/skip': 'shared',
  '/docs/configuration/lists': 'shared',
  '/docs/configuration/bans': 'shared',
  '/docs/configuration/points': 'shared',

  // Stores. Both packages export every store below except ./stores/cloudflare,
  // which only @joint-ops/hitlimit has.
  '/docs/stores/overview': 'shared',
  '/docs/stores/memory': 'shared',
  '/docs/stores/sqlite': 'shared',
  '/docs/stores/redis': 'shared',
  '/docs/stores/valkey': 'shared',
  '/docs/stores/dragonfly': 'shared',
  '/docs/stores/kividb': 'shared',
  '/docs/stores/postgres': 'shared',
  '/docs/stores/mongodb': 'shared',
  '/docs/stores/mysql': 'shared',
  '/docs/stores/drizzle': 'shared',
  '/docs/stores/prisma': 'shared',
  '/docs/stores/upstash': 'shared',
  '/docs/stores/dynamo': 'shared',
  '/docs/stores/etcd': 'shared',
  '/docs/stores/memcached': 'shared',
  '/docs/stores/cluster': 'shared',
  '/docs/stores/multi-region': 'shared',
  '/docs/stores/cloudflare': 'node',
  '/docs/stores/custom': 'shared',

  // Guides
  '/docs/guides/migrating-to-2': 'shared',
  '/docs/guides/production': 'shared',
  '/docs/guides/proxies': 'shared',
  '/docs/guides/scaling': 'shared',
  '/docs/guides/monitoring': 'shared',
  '/docs/guides/testing': 'shared',

  // Examples: one set per runtime
  '/docs/examples': 'node',
  '/docs/examples/saas': 'node',
  '/docs/examples/auth': 'node',
  '/docs/examples/ecommerce': 'node',
  '/docs/examples/social': 'node',
  '/docs/examples/gaming': 'node',
  '/docs/examples/cinema': 'node',
  '/docs/examples/usher': 'node',
  '/docs/bun/examples': 'bun',
  '/docs/bun/examples/saas': 'bun',
  '/docs/bun/examples/auth': 'bun',

  // API reference: one hitlimit() and stores page per package, shared types
  '/docs/api/hitlimit': 'node',
  '/docs/api/stores': 'node',
  '/docs/api/types': 'shared',
  '/docs/bun/api/hitlimit': 'bun',
  '/docs/bun/api/stores': 'bun',
};

/**
 * Runtime-specific pages that have a real equivalent in the other runtime
 * (Node.js page -> Bun page). The switcher goes to the counterpart; a
 * runtime-specific page without one goes to DOCS_START.
 */
const nodeToBunPages: Record<string, string> = {
  '/docs/quick-start': '/docs/bun/quick-start',
  '/docs/adapters/node': '/docs/bun/bun-serve',
  '/docs/examples': '/docs/bun/examples',
  '/docs/examples/saas': '/docs/bun/examples/saas',
  '/docs/examples/auth': '/docs/bun/examples/auth',
  '/docs/api/hitlimit': '/docs/bun/api/hitlimit',
  '/docs/api/stores': '/docs/bun/api/stores',
};

export const runtimeCounterparts: Record<string, string> = {
  ...nodeToBunPages,
  ...Object.fromEntries(Object.entries(nodeToBunPages).map(([node, bun]) => [bun, node])),
};

/** "/docs/stores/redis/" -> "/docs/stores/redis" */
export function normalizeDocsPath(path: string): string {
  const clean = path.split('#')[0].split('?')[0].replace(/\/+$/, '');
  return clean || '/';
}

/** Runtime a page belongs to. Throws for an unclassified docs page so the build fails. */
export function getPageRuntime(path: string): PageRuntime {
  const normalized = normalizeDocsPath(path);
  const runtime = pageRuntimes[normalized];
  if (!runtime) {
    throw new Error(
      `Docs page "${normalized}" has no runtime classification. Add it to pageRuntimes in src/config/navigation.ts.`
    );
  }
  return runtime;
}

/** True when a page may be shown or linked while `runtime` is the active mode */
export function isPageInRuntime(path: string, runtime: Runtime): boolean {
  const pageRuntime = pageRuntimes[normalizeDocsPath(path)];
  return pageRuntime === 'shared' || pageRuntime === runtime;
}

/**
 * Where the runtime switcher goes from `path` when `target` is chosen.
 * Returns null when the page is valid for the target runtime (stay on the page).
 */
export function getSwitchTarget(path: string, target: Runtime): string | null {
  const normalized = normalizeDocsPath(path);
  if (isPageInRuntime(normalized, target)) return null;
  return runtimeCounterparts[normalized] ?? DOCS_START;
}

export interface NavItem {
  label: string;
  href: string;
}

export interface SubSection {
  title: string;
  items: NavItem[];
}

export interface NavSection {
  title: string;
  icon: string;
  items?: NavItem[];
  subsections?: SubSection[];
}

/**
 * Node.js documentation sidebar structure
 */
export const nodeNavigation: NavSection[] = [
  {
    title: 'Getting Started',
    icon: 'rocket',
    items: [
      { label: 'Introduction', href: '/docs' },
      { label: 'Installation', href: '/docs/installation' },
      { label: 'Quick Start', href: '/docs/quick-start' },
      { label: 'Evaluating hitlimit', href: '/docs/why-hitlimit' },
      { label: 'Comparison', href: '/docs/comparison' },
    ],
  },
  {
    title: 'Adapters',
    icon: 'plug',
    items: [
      { label: 'Express.js', href: '/docs/adapters/express' },
      { label: 'Fastify', href: '/docs/adapters/fastify' },
      { label: 'Hono', href: '/docs/adapters/hono' },
      { label: 'NestJS', href: '/docs/adapters/nestjs' },
      { label: 'Node.js HTTP', href: '/docs/adapters/node' },
      { label: 'Koa', href: '/docs/adapters/koa' },
      { label: 'h3', href: '/docs/adapters/h3' },
      { label: 'Nuxt & Nitro', href: '/docs/adapters/nuxt' },
      { label: 'Web (Request/Response)', href: '/docs/adapters/web' },
      { label: 'WebSocket Messages', href: '/docs/adapters/websocket' },
    ],
  },
  {
    title: 'Configuration',
    icon: 'settings',
    items: [
      { label: 'All Options', href: '/docs/configuration/options' },
      { label: 'Time Windows', href: '/docs/configuration/window' },
      { label: 'Tiered Limits', href: '/docs/configuration/tiered' },
      { label: 'Algorithms', href: '/docs/configuration/algorithm' },
      { label: 'Several Limits', href: '/docs/configuration/limits' },
      { label: 'Request Cost', href: '/docs/configuration/cost' },
      { label: 'Count Failed/Successful Only', href: '/docs/configuration/skip-responses' },
      { label: 'Request Queueing', href: '/docs/configuration/queue' },
      { label: 'Fallback Store', href: '/docs/configuration/fallback' },
      { label: 'Custom Keys', href: '/docs/configuration/custom-key' },
      { label: 'Custom Responses', href: '/docs/configuration/custom-response' },
      { label: 'Headers', href: '/docs/configuration/headers' },
      { label: 'Skip', href: '/docs/configuration/skip' },
      { label: 'Allow & Block Lists', href: '/docs/configuration/lists' },
      { label: 'Bans', href: '/docs/configuration/bans' },
      { label: 'Penalty & Reward', href: '/docs/configuration/points' },
    ],
  },
  {
    title: 'Storage Backends',
    icon: 'database',
    items: [
      { label: 'Overview', href: '/docs/stores/overview' },
      { label: 'Memory Store', href: '/docs/stores/memory' },
      { label: 'SQLite Store', href: '/docs/stores/sqlite' },
      { label: 'Redis Store', href: '/docs/stores/redis' },
      { label: 'Valkey Store', href: '/docs/stores/valkey' },
      { label: 'DragonflyDB Store', href: '/docs/stores/dragonfly' },
      { label: 'KiviDB Store', href: '/docs/stores/kividb' },
      { label: 'Postgres Store', href: '/docs/stores/postgres' },
      { label: 'MongoDB Store', href: '/docs/stores/mongodb' },
      { label: 'MySQL Store', href: '/docs/stores/mysql' },
      { label: 'Drizzle Store', href: '/docs/stores/drizzle' },
      { label: 'Prisma Store', href: '/docs/stores/prisma' },
      { label: 'Upstash Store', href: '/docs/stores/upstash' },
      { label: 'DynamoDB Store', href: '/docs/stores/dynamo' },
      { label: 'etcd Store', href: '/docs/stores/etcd' },
      { label: 'Memcached Store', href: '/docs/stores/memcached' },
      { label: 'Cluster Store', href: '/docs/stores/cluster' },
      { label: 'Multi-Region Store', href: '/docs/stores/multi-region' },
      { label: 'Cloudflare Durable Objects', href: '/docs/stores/cloudflare' },
      { label: 'Custom Stores', href: '/docs/stores/custom' },
    ],
  },
  {
    title: 'Guides',
    icon: 'book',
    items: [
      { label: 'Migrating from 1.x to 2.0', href: '/docs/guides/migrating-to-2' },
      { label: 'Production Deployment', href: '/docs/guides/production' },
      { label: 'Behind a Proxy', href: '/docs/guides/proxies' },
      { label: 'Scaling', href: '/docs/guides/scaling' },
      { label: 'Monitoring', href: '/docs/guides/monitoring' },
      { label: 'Testing', href: '/docs/guides/testing' },
    ],
  },
  {
    title: 'Examples',
    icon: 'layers',
    items: [
      { label: 'Overview', href: '/docs/examples' },
      { label: 'SaaS API', href: '/docs/examples/saas' },
      { label: 'Authentication', href: '/docs/examples/auth' },
      { label: 'E-commerce', href: '/docs/examples/ecommerce' },
      { label: 'Social Platform', href: '/docs/examples/social' },
      { label: 'Gaming Backend', href: '/docs/examples/gaming' },
      { label: 'Cinema Booking', href: '/docs/examples/cinema' },
      { label: 'In Production: Usher', href: '/docs/examples/usher' },
    ],
  },
  {
    title: 'API Reference',
    icon: 'code',
    items: [
      { label: 'hitlimit()', href: '/docs/api/hitlimit' },
      { label: 'Stores API', href: '/docs/api/stores' },
      { label: 'TypeScript Types', href: '/docs/api/types' },
    ],
  },
  {
    title: 'Benchmarks',
    icon: 'activity',
    items: [
      { label: 'Performance Results', href: '/docs/benchmarks' },
    ],
  },
];

/**
 * Bun documentation sidebar structure
 */
export const bunNavigation: NavSection[] = [
  {
    title: 'Getting Started',
    icon: 'rocket',
    items: [
      { label: 'Introduction', href: '/docs' },
      { label: 'Installation', href: '/docs/installation' },
      { label: 'Quick Start', href: '/docs/bun/quick-start' },
      { label: 'Evaluating hitlimit', href: '/docs/why-hitlimit' },
      { label: 'Comparison', href: '/docs/comparison' },
    ],
  },
  {
    title: 'Adapters',
    icon: 'plug',
    items: [
      { label: 'Bun.serve', href: '/docs/bun/bun-serve' },
      { label: 'Elysia Plugin', href: '/docs/bun/elysia' },
      { label: 'Hono', href: '/docs/adapters/hono' },
      { label: 'WebSocket Messages', href: '/docs/adapters/websocket' },
    ],
  },
  {
    title: 'Configuration',
    icon: 'settings',
    items: [
      { label: 'All Options', href: '/docs/configuration/options' },
      { label: 'Time Windows', href: '/docs/configuration/window' },
      { label: 'Tiered Limits', href: '/docs/configuration/tiered' },
      { label: 'Algorithms', href: '/docs/configuration/algorithm' },
      { label: 'Several Limits', href: '/docs/configuration/limits' },
      { label: 'Request Cost', href: '/docs/configuration/cost' },
      { label: 'Count Failed/Successful Only', href: '/docs/configuration/skip-responses' },
      { label: 'Request Queueing', href: '/docs/configuration/queue' },
      { label: 'Fallback Store', href: '/docs/configuration/fallback' },
      { label: 'Custom Keys', href: '/docs/configuration/custom-key' },
      { label: 'Custom Responses', href: '/docs/configuration/custom-response' },
      { label: 'Headers', href: '/docs/configuration/headers' },
      { label: 'Skip', href: '/docs/configuration/skip' },
      { label: 'Allow & Block Lists', href: '/docs/configuration/lists' },
      { label: 'Bans', href: '/docs/configuration/bans' },
      { label: 'Penalty & Reward', href: '/docs/configuration/points' },
    ],
  },
  {
    title: 'Storage Backends',
    icon: 'database',
    items: [
      { label: 'Overview', href: '/docs/stores/overview' },
      { label: 'Memory Store', href: '/docs/stores/memory' },
      { label: 'SQLite Store', href: '/docs/stores/sqlite' },
      { label: 'Redis Store', href: '/docs/stores/redis' },
      { label: 'Valkey Store', href: '/docs/stores/valkey' },
      { label: 'DragonflyDB Store', href: '/docs/stores/dragonfly' },
      { label: 'KiviDB Store', href: '/docs/stores/kividb' },
      { label: 'Postgres Store', href: '/docs/stores/postgres' },
      { label: 'MongoDB Store', href: '/docs/stores/mongodb' },
      { label: 'MySQL Store', href: '/docs/stores/mysql' },
      { label: 'Drizzle Store', href: '/docs/stores/drizzle' },
      { label: 'Prisma Store', href: '/docs/stores/prisma' },
      { label: 'Upstash Store', href: '/docs/stores/upstash' },
      { label: 'DynamoDB Store', href: '/docs/stores/dynamo' },
      { label: 'etcd Store', href: '/docs/stores/etcd' },
      { label: 'Memcached Store', href: '/docs/stores/memcached' },
      { label: 'Cluster Store', href: '/docs/stores/cluster' },
      { label: 'Multi-Region Store', href: '/docs/stores/multi-region' },
      { label: 'Custom Stores', href: '/docs/stores/custom' },
    ],
  },
  {
    title: 'Guides',
    icon: 'book',
    items: [
      { label: 'Migrating from 1.x to 2.0', href: '/docs/guides/migrating-to-2' },
      { label: 'Production Deployment', href: '/docs/guides/production' },
      { label: 'Behind a Proxy', href: '/docs/guides/proxies' },
      { label: 'Scaling', href: '/docs/guides/scaling' },
      { label: 'Monitoring', href: '/docs/guides/monitoring' },
      { label: 'Testing', href: '/docs/guides/testing' },
    ],
  },
  {
    title: 'Examples',
    icon: 'layers',
    items: [
      { label: 'Overview', href: '/docs/bun/examples' },
      { label: 'SaaS API', href: '/docs/bun/examples/saas' },
      { label: 'Authentication', href: '/docs/bun/examples/auth' },
    ],
  },
  {
    title: 'API Reference',
    icon: 'code',
    items: [
      { label: 'hitlimit()', href: '/docs/bun/api/hitlimit' },
      { label: 'Stores API', href: '/docs/bun/api/stores' },
      { label: 'TypeScript Types', href: '/docs/api/types' },
    ],
  },
  {
    title: 'Benchmarks',
    icon: 'activity',
    items: [
      { label: 'Performance Results', href: '/docs/benchmarks' },
    ],
  },
];

/**
 * Get navigation array for a given runtime
 */
export const getNavigation = (runtime: 'node' | 'bun'): NavSection[] =>
  runtime === 'bun' ? bunNavigation : nodeNavigation;

// Every sidebar link must point to a page that is valid for that sidebar's
// runtime, and every counterpart must be a page of the other runtime.
for (const runtime of RUNTIMES) {
  for (const section of getNavigation(runtime)) {
    for (const item of section.items ?? []) {
      if (!isPageInRuntime(item.href, runtime)) {
        throw new Error(`${RUNTIME_LABELS[runtime]} sidebar links to ${item.href}, which is not a ${RUNTIME_LABELS[runtime]} or shared page.`);
      }
    }
  }
}
for (const [from, to] of Object.entries(runtimeCounterparts)) {
  const a = pageRuntimes[from];
  const b = pageRuntimes[to];
  if (!a || !b || a === 'shared' || b === 'shared' || a === b) {
    throw new Error(`Bad runtime counterpart: ${from} -> ${to}`);
  }
}

/**
 * Backward-compatible default export
 */
export const navigation = nodeNavigation;

/**
 * Get a flat list of all navigation items in order
 */
export function getFlatNavigation(runtime: 'node' | 'bun' = 'node'): NavItem[] {
  const items: NavItem[] = [];
  const nav = getNavigation(runtime);

  for (const section of nav) {
    if (section.items) {
      items.push(...section.items);
    }
    if (section.subsections) {
      for (const sub of section.subsections) {
        items.push(...sub.items);
      }
    }
  }

  return items;
}

/**
 * Navigation result for prev/next links
 */
export interface NavLink {
  label: string;
  href: string;
  section: string;
}

export interface PageNavigation {
  prev: NavLink | null;
  next: NavLink | null;
  current: NavLink | null;
}

/**
 * Get previous and next pages for a given path
 */
export function getPageNavigation(currentPath: string, runtime: 'node' | 'bun' = 'node'): PageNavigation {
  const flatNav = getFlatNavigation(runtime);
  const nav = getNavigation(runtime);

  // Normalize path (remove trailing slash)
  const normalizedPath = currentPath.endsWith('/') && currentPath !== '/'
    ? currentPath.slice(0, -1)
    : currentPath;

  // Find current page index
  const currentIndex = flatNav.findIndex(
    item => item.href === normalizedPath || item.href + '/' === currentPath
  );

  if (currentIndex === -1) {
    return { prev: null, next: null, current: null };
  }

  // Find section for each item
  const findSection = (href: string): string => {
    for (const section of nav) {
      if (section.items?.some(item => item.href === href)) {
        return section.title;
      }
      if (section.subsections) {
        for (const sub of section.subsections) {
          if (sub.items.some(item => item.href === href)) {
            return `${section.title} - ${sub.title}`;
          }
        }
      }
    }
    return '';
  };

  const currentItem = flatNav[currentIndex];
  const prevItem = currentIndex > 0 ? flatNav[currentIndex - 1] : null;
  const nextItem = currentIndex < flatNav.length - 1 ? flatNav[currentIndex + 1] : null;

  return {
    prev: prevItem ? { ...prevItem, section: findSection(prevItem.href) } : null,
    next: nextItem ? { ...nextItem, section: findSection(nextItem.href) } : null,
    current: { ...currentItem, section: findSection(currentItem.href) },
  };
}

/**
 * Find which section contains the active page
 */
export function getActiveSectionIndex(currentPath: string, runtime: 'node' | 'bun' = 'node'): number {
  const normalizedPath = currentPath.endsWith('/') && currentPath !== '/'
    ? currentPath.slice(0, -1)
    : currentPath;

  const nav = getNavigation(runtime);

  return nav.findIndex(section => {
    if (section.items) {
      return section.items.some(
        item => normalizedPath === item.href || currentPath === item.href + '/'
      );
    }
    if (section.subsections) {
      return section.subsections.some(sub =>
        sub.items.some(
          item => normalizedPath === item.href || currentPath === item.href + '/'
        )
      );
    }
    return false;
  });
}

/**
 * Get total item count for a section
 */
export function getSectionItemCount(section: NavSection): number {
  if (section.items) {
    return section.items.length;
  }
  if (section.subsections) {
    return section.subsections.reduce((acc, sub) => acc + sub.items.length, 0);
  }
  return 0;
}
