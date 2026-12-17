const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '../..');
const declarations = path.join(
  root,
  'node_modules/@adapty/core/dist/index.d.mts',
);
const CE_METHODS = [
  'adapty_ui_subscribe_custom_elements',
  'adapty_ui_unsubscribe_custom_elements',
  'adapty_ui_send_custom_element_message',
  'adapty_ui_surrender_custom_element',
];

// Needs the core that ships wire v1 (see the I14 release gate in the docs)
const maybe =
  fs.existsSync(declarations) &&
  CE_METHODS.every(m => fs.readFileSync(declarations, 'utf8').includes(m))
    ? describe
    : describe.skip;

maybe('bridge api coverage gate', () => {
  const run = () =>
    spawnSync('node', ['scripts/check-bridge-api-test-coverage.js'], {
      cwd: root,
      encoding: 'utf8',
    });

  it('passes with the custom element raw RPC methods', () => {
    const result = run();
    expect(result.stdout).not.toContain('MISSING PUBLIC API METHODS');
    expect(result.status).toBe(0);
  });

  it('reports the raw RPC methods as covered by the hook tests', () => {
    const { stdout } = run();
    expect(stdout).toContain('Raw RPC methods covered by hook tests');
    CE_METHODS.forEach(m => expect(stdout).toContain(m));
  });

  it('every raw RPC method is exercised by the hook test file', () => {
    const tests = fs.readFileSync(
      path.join(root, 'src/ui/custom-elements-v1.test.tsx'),
      'utf8',
    );
    CE_METHODS.forEach(m => expect(tests).toContain(`'${m}'`));
  });
});
