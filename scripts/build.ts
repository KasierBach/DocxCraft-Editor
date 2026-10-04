// A developer's .env must not ship React's development runtime in a release.
process.env.NODE_ENV = 'production';
const { build } = await import('vite');
await build();
