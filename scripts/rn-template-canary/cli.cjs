#!/usr/bin/env node
/**
 * RN template canary CLI: argument parsing and dispatch only.
 *
 *   cli.cjs resolve-version [--override <v>] [--stable-only]
 *   cli.cjs install-sdk <appDir> --sdk <tgz> --rn-version <v> --state-dir <dir>
 *   cli.cjs prepare <appDir> --mode <mode> [--control] --state-dir <dir>
 *   cli.cjs verify-ios <appDir> --mode <m> --products <dir> --app-name <n>
 *   cli.cjs verify-android <appDir> [--config release|debug]
 *   cli.cjs report --out <f> --platform <p> --mode <m> --variant <v> [--label <id>] --state-dir <dir>
 *   cli.cjs summarize --reports-dir <dir> --rn-version <v> --cli-version <v>
 *
 * Exit codes: 0 ok, 1 failure, 2 usage error, 3 template drift.
 */
'use strict';

const fs = require('fs');
const { execFileSync } = require('child_process');
const { parseArgs } = require('util');

const versions = require('./versions.cjs');
const { MODES, TemplateDriftError } = require('./patch.cjs');
const { appendNote, installSdk, prepareApp } = require('./prepare.cjs');
const verify = require('./verify.cjs');
const report = require('./report.cjs');

class UsageError extends Error {}
class VerifyError extends Error {}

function reportFailures(failures) {
  if (failures.length) throw new VerifyError(failures.join('\n'));
}

const STATE_DIR = { type: 'string', required: true };
const REPORT_MODES = [...verify.IOS_MODES, 'default'];

// args: positional names; options: parseArgs options plus `required` / `choices` / `pattern`
const COMMANDS = {
  'resolve-version': {
    usage: 'resolve-version [--override <v>] [--stable-only]',
    args: [],
    options: {
      override: { type: 'string' },
      'stable-only': { type: 'boolean' },
    },
    run: (o, deps) => {
      // An override needs no registry access
      const tags = o.override ? {} : deps.fetchDistTags();
      const version = versions.pickVersion(tags, {
        override: o.override,
        stableOnly: o['stable-only'],
      });
      deps.stdout.write(`${version}\n`);
    },
  },
  'install-sdk': {
    usage:
      'install-sdk <appDir> --sdk <tgz> --rn-version <v> --state-dir <dir>',
    args: ['appDir'],
    options: {
      sdk: { type: 'string', required: true },
      'rn-version': { type: 'string', required: true },
      'state-dir': STATE_DIR,
    },
    run: (o, deps) =>
      installSdk(
        o.appDir,
        { sdk: o.sdk, rnVersion: o['rn-version'], stateDir: o['state-dir'] },
        deps.exec,
      ),
  },
  prepare: {
    usage: `prepare <appDir> --mode <${MODES.join(
      '|',
    )}> [--control] --state-dir <dir>`,
    args: ['appDir'],
    options: {
      mode: { type: 'string', required: true, choices: MODES },
      control: { type: 'boolean' },
      'state-dir': STATE_DIR,
    },
    run: o =>
      prepareApp(o.appDir, {
        mode: o.mode,
        control: Boolean(o.control),
        stateDir: o['state-dir'],
      }),
  },
  'verify-ios': {
    usage: `verify-ios <appDir> --mode <${verify.IOS_MODES.join(
      '|',
    )}> --products <dir> --app-name <n>`,
    args: ['appDir'],
    options: {
      mode: { type: 'string', required: true, choices: verify.IOS_MODES },
      products: { type: 'string', required: true },
      'app-name': { type: 'string', required: true },
    },
    run: (o, deps) =>
      reportFailures(
        verify.verifyIos(
          {
            appDir: o.appDir,
            mode: o.mode,
            productsDir: o.products,
            appName: o['app-name'],
          },
          deps.capture,
        ),
      ),
  },
  'verify-android': {
    usage: `verify-android <appDir> [--config <${verify.ANDROID_CONFIGS.join(
      '|',
    )}>]`,
    args: ['appDir'],
    options: {
      config: { type: 'string', choices: verify.ANDROID_CONFIGS },
    },
    run: o =>
      reportFailures(
        verify.verifyAndroid({
          appDir: o.appDir,
          config: o.config || 'release',
        }),
      ),
  },
  report: {
    usage: `report --out <file> --platform <ios|android> --mode <${REPORT_MODES.join(
      '|',
    )}> --variant <adapty|control> [--label <id>] --state-dir <dir>`,
    args: [],
    options: {
      out: { type: 'string', required: true },
      platform: { type: 'string', required: true, choices: ['ios', 'android'] },
      mode: { type: 'string', required: true, choices: REPORT_MODES },
      variant: {
        type: 'string',
        required: true,
        choices: ['adapty', 'control'],
      },
      label: { type: 'string', pattern: report.LABEL_RE },
      'state-dir': STATE_DIR,
    },
    run: (o, deps) =>
      report.writeReport({
        out: o.out,
        platform: o.platform,
        mode: o.mode,
        variant: o.variant,
        label: o.label,
        stateDir: o['state-dir'],
        env: deps.env,
        now: deps.now,
      }),
  },
  summarize: {
    usage: 'summarize --reports-dir <dir> --rn-version <v> --cli-version <v>',
    args: [],
    options: {
      'reports-dir': { type: 'string', required: true },
      'rn-version': { type: 'string', required: true },
      'cli-version': { type: 'string', required: true },
    },
    run: (o, deps) => {
      const { markdown, warnings } = report.summarize({
        reportsDir: o['reports-dir'],
        rnVersion: o['rn-version'],
        cliVersion: o['cli-version'],
        env: deps.env,
      });
      for (const w of warnings) deps.stderr.write(`${w}\n`);
      deps.stdout.write(markdown);
    },
  },
};

function usageText() {
  const lines = Object.values(COMMANDS).map(c => `  cli.cjs ${c.usage}`);
  return `Usage:\n${lines.join('\n')}\n`;
}

function parse(command, argv) {
  const spec = COMMANDS[command];
  const options = {};
  for (const [name, { type }] of Object.entries(spec.options)) {
    options[name] = { type };
  }
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options,
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    throw new UsageError(err.message);
  }
  const { values, positionals } = parsed;
  if (positionals.length !== spec.args.length) {
    throw new UsageError(`expected ${spec.args.length} positional argument(s)`);
  }
  for (const [name, opt] of Object.entries(spec.options)) {
    if (opt.required && !values[name]) {
      throw new UsageError(`missing --${name}`);
    }
    if (
      opt.choices &&
      values[name] !== undefined &&
      !opt.choices.includes(values[name])
    ) {
      throw new UsageError(`invalid --${name} "${values[name]}"`);
    }
    if (
      opt.pattern &&
      values[name] !== undefined &&
      !opt.pattern.test(values[name])
    ) {
      throw new UsageError(`invalid --${name} "${values[name]}"`);
    }
  }
  const out = { ...values };
  spec.args.forEach((name, i) => {
    out[name] = positionals[i];
  });
  return out;
}

const DEFAULT_DEPS = {
  exec: (cmd, args, opts) =>
    execFileSync(cmd, args, { stdio: 'inherit', ...opts }),
  capture: verify.captureExec,
  fetchDistTags: versions.fetchDistTags,
  stdout: process.stdout,
  stderr: process.stderr,
  env: process.env,
  now: () => new Date(),
};

function runCli(argv, deps = {}) {
  const d = { ...DEFAULT_DEPS, ...deps };
  const [command, ...rest] = argv;
  try {
    if (!COMMANDS[command]) {
      throw new UsageError(
        command ? `unknown command "${command}"` : 'no command',
      );
    }
    const opts = parse(command, rest);
    if (opts['state-dir']) {
      fs.mkdirSync(opts['state-dir'], { recursive: true });
    }
    COMMANDS[command].run(opts, d);
    return 0;
  } catch (err) {
    if (err instanceof UsageError) {
      d.stderr.write(`${err.message}\n${usageText()}`);
      return 2;
    }
    if (err instanceof TemplateDriftError) {
      d.stderr.write(`${err.message}\n`);
      return 3;
    }
    if (err instanceof VerifyError) {
      const lines = err.message.split('\n').map(l => `FATAL: ${l}\n`);
      d.stderr.write(lines.join(''));
      return 1;
    }
    d.stderr.write(
      `${command}: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 1;
  }
}

module.exports = { runCli, appendNote, COMMANDS };

if (require.main === module) {
  process.exitCode = runCli(process.argv.slice(2));
}
