/**
 * Pins the removal of the legacy record-replay path of custom elements: its
 * files, symbols, wire methods and the Compose build wiring that only it needed
 * stay gone; the v1 adapters are the only custom element path.
 */
import fs from 'fs';
import path from 'path';

const ROOT = path.join(__dirname, '..', '..');
const exists = (file: string): boolean => fs.existsSync(path.join(ROOT, file));

const walk = (dir: string): string[] =>
  fs
    .readdirSync(path.join(ROOT, dir), { withFileTypes: true })
    .flatMap(entry => {
      const rel = path.join(dir, entry.name);
      return entry.isDirectory() ? walk(rel) : [rel];
    });

const isTest = (file: string): boolean =>
  /(^|\/)__tests__\//.test(file) || /\.test\.[tj]sx?$/.test(file);

// Library sources, excluding tests (they name the removed symbols)
const SOURCES = [
  ...walk('src').filter(file => /\.(ts|tsx)$/.test(file) && !isTest(file)),
  ...walk('ios').filter(file => /\.(swift|mm|m|h)$/.test(file)),
  ...walk('android/src').filter(file => /\.kt$/.test(file)),
  'android/build.gradle',
];
const read = (file: string): string =>
  fs.readFileSync(path.join(ROOT, file), 'utf8');

describe('legacy custom elements path is gone', () => {
  it.each([
    'src/ui/custom-elements.tsx',
    'src/ui/custom-elements.test.tsx',
    'ios/AdaptyCustomElements.swift',
    'android/src/main/kotlin/com/adapty/react/AdaptyCustomElements.kt',
  ])('has no %s', file => {
    expect(exists(file)).toBe(false);
  });

  it.each([
    'flow_view_sync',
    'custom_element_send_message',
    'flow_view_custom_element_state',
    'adapty-custom-element:',
    'flowViewSync',
    'useFlowViewSession',
    'applyLiveRecord',
    'applyReplay',
    'parseRecord',
    'SYNC_RETRY_DELAYS_MS',
    'TOMBSTONE_RESYNC',
    'EMPTY_CUSTOM_ELEMENTS_STATE',
    'AdaptyCustomElementSlots',
    'AdaptyRNCustomElementsResolver',
    'AdaptyCustomElementHost',
    'AdaptyCustomElementInstance',
    'CustomElementInstance',
    'CustomElementContainer',
    'customElementSlotId',
    'RawEventEmitter',
  ])('mentions no %s in library sources', symbol => {
    const hits = SOURCES.filter(file => read(file).includes(symbol));
    expect(hits).toEqual([]);
  });

  it('has no \\bCustomElementSlots\\b (legacy slots component) or CustomElementHost', () => {
    const hits = SOURCES.filter(file =>
      /\b(CustomElementSlots|CustomElementHost)\b/.test(read(file)),
    );
    expect(hits).toEqual([]);
  });

  it('selects no protocol: a missing v1 protocol is an ordinary flow', () => {
    const view = read('src/ui/AdaptyFlowView.tsx');
    expect(view).not.toMatch(/legacy/i);
    expect(view).not.toContain("from './custom-elements'");
  });
});

describe('android build carries no Compose wiring', () => {
  const gradle = read('android/build.gradle');

  it.each([
    'kotlin.plugin.compose',
    'compose-compiler-gradle-plugin',
    'composeOptions',
    'kotlinCompilerExtensionVersion',
    'compose true',
    'adaptyKotlinMajor',
  ])('does not mention %s', needle => {
    expect(gradle).not.toContain(needle);
  });

  it('uses no Compose API in the library sources', () => {
    const hits = SOURCES.filter(
      file => file.endsWith('.kt') && read(file).includes('androidx.compose'),
    );
    expect(hits).toEqual([]);
  });
});
