import { defineConfig } from 'vitest/config';

// React Email templates are JSX (automatic runtime); tell esbuild to compile it.
export default defineConfig({ esbuild: { jsx: 'automatic' } });
