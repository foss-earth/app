import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { assertColdStartClean, parseOptions } from './dev-cold-start.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

describe('dev cold-start check options', () => {
  it('selects --binary, CHROME_BINARY, CHROME_BIN, or macOS Chrome, and rejects missing binary', () => {
    expect(parseOptions(['--binary=/chrome'], {}, () => false).binary).toBe('/chrome');
    expect(parseOptions([], { CHROME_BINARY: '/env-chrome' }, () => false).binary).toBe('/env-chrome');
    expect(parseOptions([], { CHROME_BIN: '/bin-chrome' }, () => false).binary).toBe('/bin-chrome');
    if (process.platform === 'darwin') {
      expect(parseOptions([], {}, () => true).binary).toMatch(/Google Chrome$/);
    }
    expect(() => parseOptions([], {}, () => false)).toThrow(/--binary/);
  });

  it('keeps output inside app/build/ and rejects unknown or repeated flags', () => {
    const defaults = parseOptions(['--binary=/chrome'], {}, () => false);
    expect(defaults.output.startsWith(path.join(root, 'build', 'cold-start') + path.sep)).toBe(true);
    expect(parseOptions(['--binary=/chrome', '--output=build/cold-start/custom'], {}, () => false).output)
      .toBe(path.join(root, 'build', 'cold-start', 'custom'));
    expect(() => parseOptions(['--binary=/chrome', '--output=../outside'], {}, () => false)).toThrow(/build/);
    expect(() => parseOptions(['--binary=/chrome', '--unknown=1'], {}, () => false)).toThrow(/Unknown/);
    expect(() => parseOptions(['--binary=/a', '--binary=/b'], {}, () => false)).toThrow(/Repeated/);
    expect(parseOptions(['--binary=/chrome', '--bridge=blocked'], {}).blockBridge).toBe(true);
    expect(() => parseOptions(['--binary=/chrome', '--bridge=unexpected'], {})).toThrow(/--bridge/);
  });
});

describe('assertColdStartClean', () => {
  const clean = () => ({
    ready: true,
    bootVisibleMs: 85,
    htmlTtfbMs: 32,
    navigations: 1,
    http504s: [],
    httpErrors: [],
    bootFailures: [],
    bootError: null,
    viteReoptimizations: [],
    vitePreTransformErrors: [],
    pageExceptions: [],
    devStartupObserved: true,
    requireDevStatus: true,
  });

  it('accepts a single-navigation cold start with prompt boot screen, dev startup feedback, and no errors or reloads', () => {
    expect(() => assertColdStartClean(clean())).not.toThrow();
  });

  it('requires a real bridge failure and exactly one visible error in the automatically opened Log tab', () => {
    const blocked = { ...clean(), blockBridge: true, scriptErrors: ['/app/dev/agentBridgeClient.ts'], visibleBridgeErrors: 1 };
    expect(() => assertColdStartClean(blocked)).not.toThrow();
    expect(() => assertColdStartClean({ ...blocked, scriptErrors: [] })).toThrow(/bridge script/);
    expect(() => assertColdStartClean({ ...blocked, visibleBridgeErrors: 0 })).toThrow(/Log tab/);
    expect(() => assertColdStartClean({ ...blocked, visibleBridgeErrors: 2 })).toThrow(/Log tab/);
    expect(() => assertColdStartClean({ ...blocked, blockBridge: false })).toThrow(/script failure/);
  });

  it('flags 504 Outdated Optimize Dep, boot terminal failures, reloads, re-optimizations, slow boot paint, and missing dev startup status', () => {
    expect(() => assertColdStartClean({ ...clean(), navigations: 3 })).toThrow(/Expected 1 navigation/);
    expect(() => assertColdStartClean({ ...clean(), http504s: ['504 Outdated Optimize Dep /deps/x.js'] })).toThrow(/504/);
    expect(() => assertColdStartClean({ ...clean(), bootFailures: ['["The app could not download."]'] })).toThrow(/Boot terminal/);
    expect(() => assertColdStartClean({ ...clean(), viteReoptimizations: ['optimized dependencies changed. reloading'] })).toThrow(/re-optimized/);
    expect(() => assertColdStartClean({ ...clean(), vitePreTransformErrors: ['missing dep'] })).toThrow(/pre-transform/);
    expect(() => assertColdStartClean({ ...clean(), pageExceptions: ['TypeError: boom'] })).toThrow(/exception/);
    expect(() => assertColdStartClean({ ...clean(), ready: false })).toThrow(/ready state/);
    expect(() => assertColdStartClean({ ...clean(), devStartupObserved: false })).toThrow(/dev-server startup status/);
    expect(() => assertColdStartClean({ ...clean(), bootVisibleMs: 2400, htmlTtfbMs: 2350 })).toThrow(/2400 ms to appear/);
  });
});
