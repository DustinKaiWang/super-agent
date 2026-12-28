import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Override with SUPER_AGENT_API_PORT / SUPER_AGENT_WEB_PORT (or WEB_PORT) to run a second
// dev instance side by side (e.g. for headless screenshot verification).
// Default web port is 15173: 5173 falls inside Windows Hyper-V/winnat excluded port ranges
// on many machines, causing EACCES on bind.
const apiPort = Number(process.env.SUPER_AGENT_API_PORT || 4311);
const webPort = Number(process.env.SUPER_AGENT_WEB_PORT || process.env.WEB_PORT || 15173);

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: webPort,
    strictPort: false,
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${apiPort}`,
        changeOrigin: true,
      },
      '/ws': {
        target: `ws://127.0.0.1:${apiPort}`,
        ws: true,
      },
    },
  },
});
