// Resolve routes from their real directory, not the IOS/src symlink. Otherwise
// Metro emits ../../../mobile/src/app/... context keys and '/' cannot match.
export const ctx = require.context(
  '../mobile/src/app',
  true,
  /^(?:\.\/)(?!(?:(?:(?:.*\+api)|(?:\+html)))\.[tj]sx?$).*\.[tj]sx?$/,
  'sync'
);
