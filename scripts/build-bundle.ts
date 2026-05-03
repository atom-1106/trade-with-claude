// scripts/build-bundle.ts
// Usage: bun scripts/build-bundle.ts [--watch] [--minify] [--no-sourcemap]
//
// Production build: bun scripts/build-bundle.ts --minify
// Dev build:        bun scripts/build-bundle.ts
// Watch mode:       bun scripts/build-bundle.ts --watch

import * as esbuild from 'esbuild'
import { resolve, dirname } from 'path'
import { chmodSync, readFileSync, existsSync } from 'fs'
import { fileURLToPath } from 'url'

// Bun: import.meta.dir — Node 21+: import.meta.dirname — fallback
const __dir: string =
  (import.meta as any).dir ??
  (import.meta as any).dirname ??
  dirname(fileURLToPath(import.meta.url))

const ROOT = resolve(__dir, '..')
const watch = process.argv.includes('--watch')
const minify = process.argv.includes('--minify')
const noSourcemap = process.argv.includes('--no-sourcemap')

// Read version from package.json for MACRO injection
const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf-8'))
const version = pkg.version || '0.0.0-dev'

// ── Plugin: resolve bare 'src/' imports (tsconfig baseUrl: ".") ──
// The codebase uses `import ... from 'src/foo/bar.js'` which relies on
// TypeScript's baseUrl resolution. This plugin maps those to real TS files.
const srcResolverPlugin: esbuild.Plugin = {
  name: 'src-resolver',
  setup(build) {
    build.onResolve({ filter: /^src\// }, (args) => {
      const basePath = resolve(ROOT, args.path)

      // Already exists as-is
      if (existsSync(basePath)) {
        return { path: basePath }
      }

      // Strip .js/.jsx and try TypeScript extensions
      const withoutExt = basePath.replace(/\.(js|jsx)$/, '')
      for (const ext of ['.ts', '.tsx', '.js', '.jsx']) {
        const candidate = withoutExt + ext
        if (existsSync(candidate)) {
          return { path: candidate }
        }
      }

      // Try as directory with index file
      const dirPath = basePath.replace(/\.(js|jsx)$/, '')
      for (const ext of ['.ts', '.tsx', '.js', '.jsx']) {
        const candidate = resolve(dirPath, 'index' + ext)
        if (existsSync(candidate)) {
          return { path: candidate }
        }
      }

      // Let esbuild handle it (will error if truly missing)
      return undefined
    })
  },
}

// Bare modules that should be stubbed if their on-disk version is a `0.0.0-stub`
// placeholder. These packages are loaded conditionally behind feature flags
// (Bedrock, Vertex, computer-use, telemetry exporters, native NAPI addons …)
// so a permissive Proxy stub is safe and lets named-imports resolve to `null`.
const STUB_BARE_MODULES = new Set<string>([
  '@ant/claude-for-chrome-mcp',
  '@ant/computer-use-input',
  '@ant/computer-use-mcp',
  '@ant/computer-use-mcp/sentinelApps',
  '@ant/computer-use-mcp/types',
  '@ant/computer-use-swift',
  '@anthropic-ai/bedrock-sdk',
  '@anthropic-ai/foundry-sdk',
  '@anthropic-ai/mcpb',
  '@anthropic-ai/sandbox-runtime',
  '@anthropic-ai/vertex-sdk',
  '@aws-sdk/client-bedrock',
  '@aws-sdk/client-bedrock-runtime',
  '@aws-sdk/client-sts',
  '@aws-sdk/credential-provider-node',
  '@azure/identity',
  '@opentelemetry/exporter-logs-otlp-grpc',
  '@opentelemetry/exporter-logs-otlp-http',
  '@opentelemetry/exporter-logs-otlp-proto',
  '@opentelemetry/exporter-metrics-otlp-grpc',
  '@opentelemetry/exporter-metrics-otlp-http',
  '@opentelemetry/exporter-metrics-otlp-proto',
  '@opentelemetry/exporter-prometheus',
  '@opentelemetry/exporter-trace-otlp-grpc',
  '@opentelemetry/exporter-trace-otlp-http',
  '@opentelemetry/exporter-trace-otlp-proto',
  '@smithy/core',
  '@smithy/node-http-handler',
  'audio-capture-napi',
  'color-diff-napi',
  'modifiers-napi',
])

// CJS Proxy stub — used as the runtime body of the bare-module stub. Named
// exports are statically generated below by scanning import sites; the proxy
// handles dynamic `mod.X.Y(…)` chains where `Y` was never imported by name.
function buildStubSource(namedExports: Set<string>): string {
  const proxyDecl = `
const __target = function() { return null };
const __handler = {
  get: (_t, prop) => {
    if (prop === '__esModule') return true;
    if (prop === 'default') return new Proxy(__target, __handler);
    if (prop === 'then') return undefined;
    if (typeof prop === 'symbol') return undefined;
    return new Proxy(__target, __handler);
  },
  apply: () => null,
  construct: () => Object.create(null),
};
const __proxy = new Proxy(__target, __handler);
`
  const exportLines = [...namedExports]
    .filter(n => n !== 'default')
    .map(n => `export const ${n} = __proxy;`)
    .join('\n')
  return `${proxyDecl}\nexport default __proxy;\n${exportLines}\n`
}

// Scan source files for `import { … } from '<stub-pkg>'` to discover the
// named exports each stub must expose. Run once at build start.
function discoverStubExports(): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>()
  for (const pkg of STUB_BARE_MODULES) {
    result.set(pkg, new Set<string>())
  }

  const { readdirSync, statSync } = require('fs') as typeof import('fs')
  const walk = (dir: string): string[] => {
    const out: string[] = []
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === 'dist' || entry.startsWith('.')) continue
      const full = resolve(dir, entry)
      const st = statSync(full)
      if (st.isDirectory()) out.push(...walk(full))
      else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry)) out.push(full)
    }
    return out
  }

  const importRegex = /import\s+(?:type\s+)?(?:\*\s+as\s+\w+|(\w+)?\s*,?\s*\{([^}]+)\}|\{([^}]+)\}|(\w+))\s+from\s+['"]([^'"]+)['"]/g

  for (const file of walk(resolve(ROOT, 'src'))) {
    let src: string
    try { src = readFileSync(file, 'utf-8') } catch { continue }
    let m: RegExpExecArray | null
    importRegex.lastIndex = 0
    while ((m = importRegex.exec(src))) {
      const [, defWithNamed, namedA, namedB, defOnly, modPath] = m
      if (!STUB_BARE_MODULES.has(modPath)) continue
      const set = result.get(modPath)!
      const named = namedA ?? namedB
      if (named) {
        for (const piece of named.split(',')) {
          const name = piece.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0].trim()
          if (name) set.add(name)
        }
      }
      if (defWithNamed) set.add('default')
      if (defOnly) set.add('default')
    }
  }
  return result
}

const STUB_BARE_EXPORTS = discoverStubExports()

// ── Plugin: stub out missing local modules (stripped from source) ──
// Many internal modules were removed from this codebase. They are loaded
// conditionally behind feature flags, so a no-op stub is safe.
const STUB_NAMESPACE = 'missing-module-stub'
const BARE_STUB_NAMESPACE = 'bare-module-stub'
const missingModuleStubPlugin: esbuild.Plugin = {
  name: 'missing-module-stub',
  setup(build) {
    // Intercept relative/bare imports that esbuild can't resolve
    build.onResolve({ filter: /.*/ }, (args) => {
      // Bare-module stubs (Bedrock/Vertex/computer-use/telemetry/NAPI)
      if (STUB_BARE_MODULES.has(args.path)) {
        return { path: args.path, namespace: BARE_STUB_NAMESPACE }
      }

      // Only handle relative imports (./ or ../) and bare src/ imports
      if (
        !args.path.startsWith('./') &&
        !args.path.startsWith('../') &&
        !args.path.startsWith('src/')
      ) {
        return undefined
      }

      // Determine the full path
      let fullPath: string
      if (args.path.startsWith('src/')) {
        fullPath = resolve(ROOT, args.path)
      } else {
        fullPath = resolve(args.resolveDir, args.path)
      }

      // Try to find the file with various extensions
      const candidates = [fullPath]
      const withoutExt = fullPath.replace(/\.(js|jsx|ts|tsx|md|txt)$/, '')
      for (const ext of ['.ts', '.tsx', '.js', '.jsx', '.md', '.txt']) {
        candidates.push(withoutExt + ext)
      }
      // Also try index files for directories
      const dirPath = fullPath.replace(/\.(js|jsx)$/, '')
      for (const ext of ['.ts', '.tsx', '.js', '.jsx']) {
        candidates.push(resolve(dirPath, 'index' + ext))
      }

      for (const candidate of candidates) {
        if (existsSync(candidate)) {
          return undefined // File exists, let esbuild resolve normally
        }
      }

      // File is truly missing — return a stub
      return {
        path: args.path,
        namespace: STUB_NAMESPACE,
      }
    })

    // Provide empty module content for stubs
    build.onLoad({ filter: /.*/, namespace: STUB_NAMESPACE }, (args) => {
      const isMd = args.path.endsWith('.md') || args.path.endsWith('.txt')
      return {
        contents: isMd
          ? 'export default ""; export {};'
          : 'export default null; export {};',
        loader: 'js',
      }
    })

    // Bare-module Proxy stubs — emit ESM with explicit named exports
    // discovered by scanning import sites, so esbuild's static analysis
    // succeeds. Each named binding is the same Proxy that absorbs further
    // property/call access.
    build.onLoad({ filter: /.*/, namespace: BARE_STUB_NAMESPACE }, (args) => ({
      contents: buildStubSource(STUB_BARE_EXPORTS.get(args.path) ?? new Set()),
      loader: 'js',
    }))
  },
}

const buildOptions: esbuild.BuildOptions = {
  entryPoints: [resolve(ROOT, 'src/entrypoints/cli.tsx')],
  bundle: true,
  platform: 'node',
  target: ['node20', 'es2022'],
  format: 'esm',
  outdir: resolve(ROOT, 'dist'),
  outExtension: { '.js': '.mjs' },

  // Single-file output — no code splitting for CLI tools
  splitting: false,

  plugins: [srcResolverPlugin, missingModuleStubPlugin],

  // Use tsconfig for baseUrl / paths resolution (complements plugin above)
  tsconfig: resolve(ROOT, 'tsconfig.json'),

  // Alias bun:bundle to our runtime shim
  alias: {
    'bun:bundle': resolve(ROOT, 'src/shims/bun-bundle.ts'),
  },

  // Don't bundle node built-ins or problematic native packages
  external: [
    // Node built-ins (with and without node: prefix)
    'fs', 'path', 'os', 'crypto', 'child_process', 'http', 'https',
    'net', 'tls', 'url', 'util', 'stream', 'events', 'buffer',
    'querystring', 'readline', 'zlib', 'assert', 'tty', 'worker_threads',
    'perf_hooks', 'async_hooks', 'dns', 'dgram', 'cluster',
    'string_decoder', 'module', 'vm', 'constants', 'domain',
    'console', 'process', 'v8', 'inspector',
    'node:*',
    // Native addons that can't be bundled (macOS-only / native binary)
    'fsevents',
    'sharp',
    'image-processor-napi',
  ],

  jsx: 'automatic',

  // Source maps for production debugging (external .map files)
  sourcemap: noSourcemap ? false : 'external',

  // Minification for production
  minify,

  // Tree shaking (on by default, explicit for clarity)
  treeShaking: true,

  // Define replacements — inline constants at build time
  // MACRO.* — originally inlined by Bun's bundler at compile time
  // process.env.USER_TYPE — eliminates 'ant' (Anthropic-internal) code branches
  define: {
    'MACRO.VERSION': JSON.stringify(version),
    'MACRO.PACKAGE_URL': JSON.stringify('@anthropic-ai/claude-code'),
    'MACRO.ISSUES_EXPLAINER': JSON.stringify(
      'report issues at https://github.com/anthropics/claude-code/issues'
    ),
    'process.env.USER_TYPE': '"external"',
    'process.env.NODE_ENV': minify ? '"production"' : '"development"',
  },

  // Banner: shebang + createRequire for CJS compatibility in ESM bundle
  banner: {
    js: [
      '#!/usr/bin/env node',
      'import { createRequire as __createRequire__ } from "module";',
      'const require = __createRequire__(import.meta.url);',
    ].join('\n'),
  },

  // Handle the .js → .ts resolution that the codebase uses
  resolveExtensions: ['.tsx', '.ts', '.jsx', '.js', '.json'],

  logLevel: 'info',

  // Metafile for bundle analysis
  metafile: true,
}

async function main() {
  if (watch) {
    const ctx = await esbuild.context(buildOptions)
    await ctx.watch()
    console.log('Watching for changes...')
  } else {
    const startTime = Date.now()
    const result = await esbuild.build(buildOptions)

    if (result.errors.length > 0) {
      console.error('Build failed')
      process.exit(1)
    }

    // Make the output executable
    const outPath = resolve(ROOT, 'dist/cli.mjs')
    try {
      chmodSync(outPath, 0o755)
    } catch {
      // chmod may fail on some platforms, non-fatal
    }

    const elapsed = Date.now() - startTime

    // Print bundle size info
    if (result.metafile) {
      const text = await esbuild.analyzeMetafile(result.metafile, { verbose: false })
      const outFiles = Object.entries(result.metafile.outputs)
      for (const [file, info] of outFiles) {
        if (file.endsWith('.mjs')) {
          const sizeMB = ((info as { bytes: number }).bytes / 1024 / 1024).toFixed(2)
          console.log(`\n  ${file}: ${sizeMB} MB`)
        }
      }
      console.log(`\nBuild complete in ${elapsed}ms → dist/`)

      // Write metafile for further analysis
      const { writeFileSync } = await import('fs')
      writeFileSync(
        resolve(ROOT, 'dist/meta.json'),
        JSON.stringify(result.metafile),
      )
      console.log('  Metafile written to dist/meta.json')
    }
  }
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
