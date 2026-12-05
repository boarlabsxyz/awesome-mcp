import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    ignores: ['dist/', 'node_modules/', '*.js', '**/*.mjs', '!eslint.config.js'],
  },
  {
    // Plain browser scripts served from public/ (e.g. public/v2/public.js).
    // Declared by hand rather than via the `globals` package, which is not a
    // dependency; add a name here when a script needs another browser API.
    files: ['public/**/*.js'],
    languageOptions: {
      sourceType: 'script',
      globals: {
        window: 'readonly',
        document: 'readonly',
        localStorage: 'readonly',
        ResizeObserver: 'readonly',
      },
    },
  },
  {
    rules: {
      // Relaxed for existing codebase — tighten incrementally
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      'no-empty': 'warn',
      'prefer-const': 'warn',
      'preserve-caught-error': 'off',
    },
  },
);
