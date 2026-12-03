'use strict';

// App setup steps: SDK install and per-mode template edits.

const fs = require('fs');
const path = require('path');

const { isPrerelease } = require('./versions.cjs');
const { planEdits, TemplateDriftError } = require('./patch.cjs');

function appendNote(stateDir, note) {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.appendFileSync(path.join(stateDir, 'notes.txt'), `${note}\n`);
}

function installSdk(appDir, { sdk, rnVersion, stateDir }, exec) {
  const args = ['install', path.resolve(sdk)];
  // RN prereleases fall outside the SDK's react-native peer range
  if (isPrerelease(rnVersion)) {
    args.push('--legacy-peer-deps');
    appendNote(stateDir, 'peer range excludes RC');
  }
  exec('npm', args, { cwd: appDir });
}

// A template file the canary edits is gone: drift, not an I/O failure
function readTemplate(appDir, file) {
  try {
    return fs.readFileSync(path.join(appDir, file), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new TemplateDriftError(file, 'file not found');
    }
    throw err;
  }
}

function prepareApp(appDir, { mode, control, stateDir }) {
  // Apply every edit in memory first so a drift leaves the app untouched
  const texts = new Map();
  try {
    for (const { file, edit } of planEdits(mode, { control })) {
      const current = texts.has(file)
        ? texts.get(file)
        : readTemplate(appDir, file);
      texts.set(file, edit(current));
    }
  } catch (err) {
    if (err instanceof TemplateDriftError) {
      fs.writeFileSync(path.join(stateDir, 'drift'), `${err.message}\n`);
    }
    throw err;
  }
  for (const [file, text] of texts) {
    fs.writeFileSync(path.join(appDir, file), text);
  }
}

module.exports = {
  appendNote,
  installSdk,
  prepareApp,
};
