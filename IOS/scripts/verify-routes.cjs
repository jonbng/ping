const fs = require('node:fs');
const assert = require('node:assert/strict');

const bundle = fs.readFileSync(process.argv[2], 'utf8');
const maps = [...bundle.matchAll(/Object\.defineProperties\(\{\},\{([^]*?)\}\);function/g)];
const routeMap = maps.find((entry) => entry[1].includes('/_layout.tsx'));
assert.ok(routeMap, 'The app route context must exist in the bundle');
const keys = [...routeMap[1].matchAll(/"([^"\n]+)":\{enumerable/g)].map((entry) => entry[1]);
for (const required of ['./_layout.tsx', './index.tsx', './friend/[id].tsx']) {
  assert.ok(keys.includes(required), `Missing route ${required}; bundled keys: ${keys.join(', ')}`);
}
assert.ok(keys.every((key) => key.startsWith('./') && !key.includes('../')), 'Routes must not escape the context root');
console.log(`Verified ${keys.length} shared app routes, including / and /friend/[id].`);
