/**
 * Documentation Navigation Configuration
 *
 * This file defines the sidebar structure and provides utilities
 * for navigating between documentation pages.
 *
 * Two navigation trees are exported — one for Node.js docs, one for Bun docs.
 * The runtime switcher in the sidebar toggles between them.
 */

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
      { label: 'Skip & Whitelist', href: '/docs/configuration/skip' },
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
      { label: 'Upstash Store', href: '/docs/stores/upstash' },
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
      { label: 'Skip & Whitelist', href: '/docs/configuration/skip' },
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
      { label: 'Upstash Store', href: '/docs/stores/upstash' },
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
