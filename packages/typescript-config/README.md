# @repo/typescript-config

Shared TypeScript base configs. **Not published.** Internal packages extend these instead
of repeating compiler options.

- `base.json` — strict, `NodeNext` modules, `verbatimModuleSyntax`, ESM.
- `node.json` — `base.json` plus Node-targeted settings for apps/packages that run on Node.

Extend from a package's `tsconfig.json`:

```json
{ "extends": "@repo/typescript-config/node.json" }
```

Each package still sets its own `outDir`/`rootDir` so tsc never emits into `src/`.
