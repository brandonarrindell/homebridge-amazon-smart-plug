// Loaded only by the disposable Homebridge UI and its subprocesses.
import { readFileSync } from 'node:fs';

if (process.argv[1]?.endsWith('/homebridge-ui/server.js')) {
  const { household } = await import('../fixtures/alexa.mjs');
  globalThis.fetch = async (url, options) => {
    const { expired, missingDesk, unavailable } = JSON.parse(readFileSync(process.env.TEST_ALEXA_SCENARIO));
    if (expired && url.endsWith('/cookies')) return Response.json({}, { status: 403 });
    if (unavailable) throw new Error('Simulated network outage');
    const reply = await household(url, options);
    if (!missingDesk || !url.endsWith('/graphql')) return reply;
    const body = await reply.json();
    const { endpoints } = body.data;
    endpoints.items = endpoints.items.filter(item => item.friendlyName !== 'Desk');
    return Response.json(body);
  };
} else if (process.argv[1]?.endsWith('/test/ui/homebridge.js')) {
  const { default: nock } = await import('nock');
  nock.disableNetConnect();
  nock.enableNetConnect('127.0.0.1');
  const metadata = JSON.parse(readFileSync(process.env.TEST_REGISTRY_JSON));
  const plugin = metadata.versions[metadata['dist-tags'].latest];
  const npm = nock('https://registry.npmjs.org').persist();
  npm.get('/' + plugin.name).reply(200, metadata);
  npm.get('/' + plugin.name + '/latest').reply(200, plugin);
  npm.get('/-/v1/search').query(true).reply(200, { objects: [{ package: plugin }] });
  for (const [name, version] of [['homebridge', '2.6.0'], ['homebridge-config-ui-x', '5.31.0']]) {
    npm.get('/' + name + '/latest').reply(200, { name, version });
    npm.get('/' + name).reply(200, { name, version, versions: { [version]: { name, version } }, 'dist-tags': { latest: version } });
  }
}
