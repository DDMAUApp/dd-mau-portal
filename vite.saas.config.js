// SaaS side (restaurant setup / TeamManage) — a SEPARATE app.
// Built only by `npm run build:saas` into dist-saas/. The live DD Mau build
// (`npm run build` / deploy.sh, vite.config.js) never reads this file or the
// saas/ folder, so nothing here can change what staff phones run.
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'

export default defineConfig({
  root: resolve(__dirname, 'saas'),
  base: '/',
  plugins: [react()],
  css: { postcss: { plugins: [] } },   // plain CSS — no DD Mau theme
  server: { port: 5180, strictPort: true },
  build: { outDir: resolve(__dirname, 'dist-saas'), emptyOutDir: true },
})
