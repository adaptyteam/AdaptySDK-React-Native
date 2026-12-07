'use strict';

const { execFileSync } = require('child_process');

// MAJOR.MINOR.PATCH[-pre]; build metadata is not supported
const VERSION_RE =
  /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function parse(v) {
  const m = VERSION_RE.exec(String(v));
  if (!m) {
    throw new Error(`Invalid version: ${v}`);
  }
  return {
    core: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] ? m[4].split('.') : [],
  };
}

function sign(n) {
  return n > 0 ? 1 : n < 0 ? -1 : 0;
}

function compareIdentifiers(a, b) {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) return sign(Number(a) - Number(b));
  // numeric identifiers have lower precedence than alphanumeric ones
  if (aNum) return -1;
  if (bNum) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareVersions(a, b) {
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const d = sign(pa.core[i] - pb.core[i]);
    if (d !== 0) return d;
  }
  // a release outranks any prerelease of the same core
  if (!pa.pre.length || !pb.pre.length) {
    return sign(pb.pre.length - pa.pre.length);
  }
  const len = Math.min(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    const d = compareIdentifiers(pa.pre[i], pb.pre[i]);
    if (d !== 0) return d;
  }
  return sign(pa.pre.length - pb.pre.length);
}

function isPrerelease(v) {
  return parse(v).pre.length > 0;
}

function checkTag(tags, name) {
  const v = tags[name];
  if (typeof v !== 'string' || !VERSION_RE.test(v)) {
    throw new Error(`Invalid react-native dist-tag ${name}: ${v}`);
  }
}

// latest is required, next is optional
function checkDistTags(tags) {
  if (!tags || typeof tags !== 'object') {
    throw new Error('Invalid react-native dist-tag latest: no dist-tags');
  }
  checkTag(tags, 'latest');
  if (tags.next !== undefined) checkTag(tags, 'next');
  return { latest: tags.latest, next: tags.next };
}

function pickVersion(tags, opts = {}) {
  if (opts.override) {
    parse(opts.override);
    return opts.override;
  }
  const { latest, next } = checkDistTags(tags);
  if (opts.stableOnly || !next) return latest;
  return compareVersions(next, latest) > 0 ? next : latest;
}

function fetchDistTags() {
  const out = execFileSync(
    'npm',
    ['view', 'react-native', 'dist-tags', '--json'],
    {
      encoding: 'utf8',
    },
  );
  return checkDistTags(JSON.parse(out));
}

module.exports = {
  compareVersions,
  isPrerelease,
  pickVersion,
  fetchDistTags,
};
