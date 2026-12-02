import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  assetsInclude: ['**/*.gwf'],
  server: {
    host: true,
    port: 5173,
  },
});
