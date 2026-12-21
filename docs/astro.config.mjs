// @ts-check
import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';
import mdx from '@astrojs/mdx';
import expressiveCode from 'astro-expressive-code';
import sitemap from '@astrojs/sitemap';
import markdownPages from './integrations/markdown-pages.mjs';
import highlightCode from './integrations/highlight-code.mjs';

export default defineConfig({
  site: 'https://hitlimit.jointops.dev',
  // Astro 7 drops a line break between text and an inline element when it compresses
  // HTML, which glues words together ("limiter forExpress"). Keep the source whitespace.
  compressHTML: false,
  integrations: [
    expressiveCode({
      themes: ['github-dark'],
      styleOverrides: {
        borderRadius: '12px',
        codeFontFamily: 'JetBrains Mono, monospace',
        codeFontSize: '14px',
        codeLineHeight: '1.7',
      },
    }),
    mdx(),
    sitemap(),
    // Before markdownPages: both read the built HTML, and the Markdown copy ignores spans
    highlightCode(),
    markdownPages(),
  ],
  vite: {
    plugins: [tailwindcss()],
  },
});
