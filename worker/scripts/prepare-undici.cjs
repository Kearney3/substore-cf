// Workerd requires WASM modules to be registered at deploy time. Undici normally
// compiles its pinned llhttp bytes on the first HTTP/1 request.
const { readFileSync, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');

const root = dirname(require.resolve('undici/package.json'));
const path = join(root, 'lib/dispatcher/client-h1.js');
const binary = join(root, 'lib/llhttp/substore-llhttp.wasm');
const imported = "import substoreLlhttp from '../llhttp/substore-llhttp.wasm';";

const source = readFileSync(path, 'utf8');
if (!source.includes(imported)) {
  const start = source.indexOf("  const llhttpWasmData = ");
  const end = source.indexOf('  return new WebAssembly.Instance(mod, {', start);
  if (start < 0 || end < 0 || !source.startsWith("'use strict'")) throw new Error('Review the pinned Undici llhttp loader');
  const withModule = source.slice(0, start) + '  const mod = substoreLlhttp;\n\n' + source.slice(end);
  writeFileSync(path, withModule.replace("'use strict'", "'use strict'\n\n" + imported));
}
writeFileSync(binary, require(join(root, 'lib/llhttp/llhttp-wasm.js')));

// Workers' debuglog shim is enabled even without NODE_DEBUG. Keep subscription
// URLs and proxy details out of the runtime console.
{
  const path = join(root, 'lib/core/diagnostics.js');
  const source = readFileSync(path, 'utf8');
  const quiet = 'Object.assign(() => {}, { enabled: false })';
  const updated = source.replace(/(?:util\.)?debuglog\('[^']+'\)/g, quiet);
  if (updated === source && !source.includes(quiet)) throw new Error('Review the pinned Undici debug logger');
  if (updated !== source) writeFileSync(path, updated);
}
