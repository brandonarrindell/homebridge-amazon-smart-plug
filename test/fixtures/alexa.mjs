// Offline discovery and power responses for setup and read-only tests.
export async function household(url, options) {
  if (url.endsWith('/register')) {
    if (JSON.parse(options.body).registration_data.app_name !== 'Homebridge Amazon Smart Plugs') throw new Error('Wrong app');
    return Response.json({ response: { success: { tokens: { bearer: { refresh_token: 'mock-sign-in' } } } } });
  }
  if (url.endsWith('/cookies')) {
    return Response.json({ response: { tokens: { cookies: { '.amazon.com': [{ Name: 'at-main', Value: 'mock-sign-in' }] } } } });
  }
  if (url.endsWith('/language')) return new Response('{}', { headers: { 'set-cookie': 'csrf=mock-csrf' } });
  if (!url.endsWith('/graphql') || options.body.includes('setEndpointFeatures')) throw new Error('No commands permitted');
  const id = 'amzn1.alexa.endpoint.00000000-0000-0000-0000-00000000000';
  if (options.body.includes('listEndpoints')) {
    return Response.json({ data: { listEndpoints: { endpoints: [{ endpointId: id + 'a', features: [
      { name: 'power', properties: [{ powerStateValue: 'ON' }] },
      { name: 'connectivity', properties: [{ reachabilityStatusValue: 'OK' }] },
    ] }] } } });
  }
  const item = (suffix, friendlyName, type = 'SMARTPLUG') =>
    ({ id: id + suffix, friendlyName, legacyAppliance: { applianceTypes: [type] } });
  return Response.json({ data: { endpoints: { items: [
    item('a', 'Lamp'), item('a', 'Duplicate'), item('b', 'Desk'), item('c', 'Fan'),
    item('d', 'Private lock', 'LOCK'), item('e', 'Private camera', 'CAMERA'),
  ] } } });
}
