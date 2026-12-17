'use strict';

// Anchor-based edits of a freshly scaffolded RN template app, per canary mode.

// pods-spm-static keeps the template Podfile: no use_frameworks!, so pods are static libraries
const MODES = ['pods-spm', 'pods-spm-static', 'pods', 'spm', 'android'];

class TemplateDriftError extends Error {
  constructor(file, detail) {
    super(`TEMPLATE DRIFT: ${file}: ${detail}`);
    this.name = 'TemplateDriftError';
  }
}

const PODFILE = 'ios/Podfile';
const GRADLE = 'android/app/build.gradle';
const APP = 'App.tsx';

// README "CocoaPods + SPM (default)": dynamic frameworks
const USE_FRAMEWORKS_DYNAMIC = 'use_frameworks! :linkage => :dynamic';

// README "CocoaPods without SPM (opt-in)": Podfile helpers require
const ADAPTY_PODFILE_REQUIRE = [
  "require Pod::Executable.execute_command('node', ['-p',",
  "  'require.resolve(",
  '    "react-native-adapty/ios/adapty_podfile.rb",',
  '    {paths: [process.argv[1]]},',
  "  )', __dir__]).strip",
].join('\n');

// README "CocoaPods without SPM (opt-in)": call before use_native_modules!
const ADAPTY_DISABLE_SPM = '  adapty_disable_spm!';

// Never executed; makes Metro and tsc resolve the SDK
const APP_SDK_REFS = [
  "import { adapty, AdaptyOnboardingView } from 'react-native-adapty';",
  'export const canaryAdaptyRefs = [adapty, AdaptyOnboardingView];',
  '',
].join('\n');

function anchorHits(lines, anchor) {
  const want = anchor.trim();
  const hits = [];
  lines.forEach((line, i) => {
    if (line.trim() === want) {
      hits.push(i);
    }
  });
  return hits;
}

function findAnchor(lines, file, anchor) {
  const want = anchor.trim();
  const hits = anchorHits(lines, want);
  if (hits.length !== 1) {
    throw new TemplateDriftError(
      file,
      `anchor "${want}" matched ${hits.length} lines, expected exactly 1`,
    );
  }
  return hits[0];
}

// Applied = the whole insertion sits right next to an anchor line; checked
// before counting anchors, as an applied insertion may repeat the anchor line
function insertedAt(lines, i, block, where) {
  const from = where === 'before' ? i - block.length : i + 1;
  return from >= 0 && block.every((line, k) => lines[from + k] === line);
}

function insertOnce(text, { file, anchor, insertion, where }) {
  const lines = text.split('\n');
  const block = insertion.split('\n');
  if (anchorHits(lines, anchor).some(i => insertedAt(lines, i, block, where))) {
    return text;
  }
  const i = findAnchor(lines, file, anchor);
  lines.splice(where === 'before' ? i : i + 1, 0, ...block);
  return lines.join('\n');
}

function replaceLineOnce(text, { file, anchor, replacement }) {
  const lines = text.split('\n');
  // Applied = the anchor is gone and exactly one line equals the replacement
  if (
    !anchorHits(lines, anchor).length &&
    anchorHits(lines, replacement).length === 1
  ) {
    return text;
  }
  lines[findAnchor(lines, file, anchor)] = replacement;
  return lines.join('\n');
}

function planEdits(mode, { control }) {
  if (!MODES.includes(mode)) {
    throw new Error(`Unknown mode: ${mode}`);
  }
  const edits = [];

  if (mode === 'pods-spm') {
    edits.push({
      file: PODFILE,
      edit: text =>
        insertOnce(text, {
          file: PODFILE,
          anchor: 'prepare_react_native_project!',
          insertion: USE_FRAMEWORKS_DYNAMIC,
          where: 'after',
        }),
    });
  }

  if (mode === 'pods' && !control) {
    edits.push(
      {
        file: PODFILE,
        edit: text =>
          insertOnce(text, {
            file: PODFILE,
            // closes the react_native_pods.rb require
            anchor: "  )', __dir__]).strip",
            insertion: ADAPTY_PODFILE_REQUIRE,
            where: 'after',
          }),
      },
      {
        file: PODFILE,
        edit: text =>
          insertOnce(text, {
            file: PODFILE,
            anchor: 'config = use_native_modules!',
            insertion: ADAPTY_DISABLE_SPM,
            where: 'before',
          }),
      },
    );
  }

  if (mode === 'android') {
    edits.push({
      file: GRADLE,
      edit: text =>
        replaceLineOnce(text, {
          file: GRADLE,
          anchor: 'def enableProguardInReleaseBuilds = false',
          replacement: 'def enableProguardInReleaseBuilds = true',
        }),
    });
  }

  if (!control) {
    edits.push({
      file: APP,
      edit: text =>
        insertOnce(text, {
          file: APP,
          anchor: 'function App() {',
          insertion: APP_SDK_REFS,
          where: 'before',
        }),
    });
  }

  return edits;
}

module.exports = {
  MODES,
  TemplateDriftError,
  insertOnce,
  planEdits,
};
