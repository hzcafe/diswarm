// Loaded before every test file (bunfig.toml). Tests run on fakes: a request to anything but this machine fails the test.
const real = globalThis.fetch;
const local = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
globalThis.fetch = Object.assign(function fetch(input: Parameters<typeof real>[0], init?: Parameters<typeof real>[1]) {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost');
  const unix = init && 'unix' in init && init.unix;
  if (!unix && !local.has(url.hostname) && url.protocol !== 'data:' && url.protocol !== 'blob:' && url.protocol !== 'file:')
    {throw new Error(`A test tried to reach ${url.host}. Tests use fakes: pass the code a fetcher or a fake of that service instead.`);}
  return real(input, init);
}, real);
