// @ts-check
import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';
import mdx from '@astrojs/mdx';
import expressiveCode from 'astro-expressive-code';
import sitemap from '@astrojs/sitemap';
import markdownPages from './integrations/markdown-pages.mjs';

export default defineConfig({
  site: 'https://hitlimit.jointops.dev',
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
    markdownPages(),
  ],
  vite: {
    plugins: [tailwindcss()],
  },
});
