// scripts/build-member-bundles.cjs
// Concatenates and minifies member CSS, core JS, and on-demand JS chunks into committed static bundles.
// Keeps GitHub Pages static hosting fast by cutting cold-load requests without breaking admin.html source files.
// RELEVANT FILES: package.json, index.html, service-worker.js, scripts/member/lazy-loader.js
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const BUNDLE_VERSION = '20261218-token-cap';

// Exact cascade order from index.html.
const CSS_FILES = [
  'styles/tailwind.css',
  'styles/tokens.css',
  'styles/app.css',
  'styles/member-shell.css',
  'styles/madness-theme.css',
  'styles/member-feedback.css',
  'styles/member-screens.css',
];

// Exact global-scope execution order for the critical Agenda boot path.
const CORE_JS_FILES = [
  'scripts/member/banner.js',
  'scripts/app-accessibility.js',
  'scripts/member/firebase.js',
  'scripts/member/helpers.js',
  'scripts/member/lazy-loader.js',
  'scripts/member/state.js',
  'scripts/member/listeners.js',
  'scripts/member/auth.js',
  'scripts/member/render.js',
  'scripts/member/screens/class-helpers.js',
  'scripts/member/screens/agenda.js',
  'scripts/member/actions.js',
  'scripts/member/interactions.js',
  'scripts/member/modal.js',
  'scripts/member/main.js',
];

// Off-path member features loaded on demand via scripts/member/lazy-loader.js.
const LAZY_JS_CHUNKS = {
  'scripts/dist/member-history.min.js': [
    'scripts/member/screens/history.js',
    'scripts/member/screens/history-backfill.js',
  ],
  'scripts/dist/member-profile.min.js': [
    'scripts/member/screens/profile.js',
  ],
  'scripts/dist/member-class-details.min.js': [
    'scripts/member/screens/class-details.js',
  ],
  'scripts/dist/member-push.min.js': [
    'scripts/member/push.js',
  ],
  'scripts/dist/member-feedback.min.js': [
    'scripts/reel-template.js',
    'scripts/member/feedback.js',
  ],
};

const CSS_OUTPUT = 'styles/member-bundle.min.css';
const CORE_JS_OUTPUT = 'scripts/dist/member-core.min.js';

function concatFiles(relPaths, separator) {
  return relPaths
    .map((rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8'))
    .join(separator);
}

function writeMinified(relOut, source, loader) {
  const esbuild = require('esbuild');
  const result = esbuild.transformSync(source, {
    loader,
    minify: true,
    target: 'es2020',
    charset: 'utf8',
    legalComments: 'none',
  });
  const absOut = path.join(ROOT, relOut);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  fs.writeFileSync(absOut, result.code, 'utf8');
  return Buffer.byteLength(result.code, 'utf8');
}

function buildMemberBundles() {
  const outputs = {};
  outputs[CSS_OUTPUT] = writeMinified(CSS_OUTPUT, concatFiles(CSS_FILES, '\n'), 'css');
  outputs[CORE_JS_OUTPUT] = writeMinified(CORE_JS_OUTPUT, concatFiles(CORE_JS_FILES, '\n;\n'), 'js');

  for (const [relOut, sources] of Object.entries(LAZY_JS_CHUNKS)) {
    outputs[relOut] = writeMinified(relOut, concatFiles(sources, '\n;\n'), 'js');
  }
  return outputs;
}

if (require.main === module) {
  const outputs = buildMemberBundles();
  for (const [file, bytes] of Object.entries(outputs)) {
    console.log(`Built ${file} (${bytes} bytes)`);
  }
}

module.exports = {
  BUNDLE_VERSION,
  CSS_FILES,
  CSS_OUTPUT,
  CORE_JS_FILES,
  CORE_JS_OUTPUT,
  LAZY_JS_CHUNKS,
  buildMemberBundles,
};
