import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// GitHub Pages serves this repo from /family-board/ — base must match.
export default defineConfig({
  plugins: [react()],
  base: '/family-board/',
});
