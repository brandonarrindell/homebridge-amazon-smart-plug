(() => {
  'use strict';
  const hb = window.homebridge;
  hb.disableSaveButton();
  const byId = id => document.getElementById(id);
  const messages = {
    expired: 'Amazon needs you to sign in again.',
    registration: 'Amazon could not complete sign-in. Open a new sign-in link and try again.',
    address: 'Copy the entire address from the Amazon tab after signing in.',
    restart: 'The sign-in link expired. Open a new link and try again.',
    storage: 'Homebridge could not access the saved sign-in. Check storage permissions.',
    network: 'Could not reach Alexa. Check your connection and try again.',
    multiple: 'This plugin needs one platform for all plugs. Check the Homebridge configuration.',
    busy: 'Another request is still running. Try again in a moment.',
    config: 'Homebridge could not update these settings. Reopen the plugin and try again.',
  };
  let original, accountId, bridge, revision = 0, busy = false;
  const selection = new Map();
  const encoder = new TextEncoder();

  function show(id) {
    for (const view of ['signin', 'selection', 'recovery', 'loading']) byId(view).hidden = id !== view;
    hb.fixScrollHeight();
  }

  function notice(text = '') {
    byId('notice').textContent = text;
    byId('notice').hidden = !text;
  }

  function savedPlug(plug) {
    return { ...plug.original, endpointId: plug.endpointId, name: plug.name.trim() };
  }

  // Use Homebridge's native Save and Close. updatePluginConfig only stages the draft.
  async function changed() {
    const current = ++revision;
    hb.disableSaveButton();
    if (byId('selection').hidden || byId('choices').hidden) return;
    const rows = [...selection.values()];
    const checked = rows.filter(row => row.checked);
    const count = checked.length;
    byId('count').textContent = count + ' of ' + rows.length + ' selected';
    byId('all').checked = count === rows.length && count > 0;
    byId('all').indeterminate = count > 0 && count < rows.length;
    byId('all').setAttribute('aria-label', byId('all').checked ? 'Deselect all plugs' : 'Select all plugs');
    let invalid = false;
    for (const row of rows) {
      row.checkbox.checked = row.checked;
      row.field.disabled = !row.checked;
      const name = row.name.trim();
      const bad = row.checked && (!name || encoder.encode(name).length > 64 || /[\p{Cc}\p{Cf}]/u.test(name));
      row.field.setAttribute('aria-invalid', String(bad));
      invalid ||= bad;
    }
    const missing = accountId && accountId !== original.accountId && checked.some(row => !row.available);
    const warning = missing ? 'Some selected plugs are missing from this account. Refresh or deselect them before saving.'
      : invalid ? 'Give each selected plug a short, nonempty name.'
      : count > 149 ? 'Choose up to 149 plugs.' : !count && rows.length ? 'Select at least one plug.' : '';
    byId('validation').textContent = warning;
    byId('validation').hidden = !warning;
    if (warning || !count) return;

    const block = { ...original, platform: original.platform || 'AmazonSmartPlugs', name: original.name || 'Amazon Smart Plugs',
      plugs: checked.map(savedPlug) };
    if (accountId) block.accountId = accountId;
    if (bridge && !block._bridge) block._bridge = bridge;
    try {
      await hb.updatePluginConfig([block]);
      if (current === revision) hb.enableSaveButton();
    } catch {
      if (current === revision) notice(messages.config);
    }
  }

  function render(result) {
    accountId = result.accountId;
    bridge = result.bridge || bridge;
    const found = new Map(result.plugs.map(row => [row.endpointId, row]));
    for (const [id, row] of selection) {
      if (!found.has(id) && !row.checked && !row.original) selection.delete(id);
    }
    for (const item of found.values()) {
      if (!selection.has(item.endpointId)) selection.set(item.endpointId, { ...item, checked: false });
    }

    const labels = new Map();
    for (const plug of found.values()) labels.set(plug.name, (labels.get(plug.name) || 0) + 1);
    const list = byId('rows');
    list.replaceChildren();
    for (const [id, row] of selection) {
      const el = byId('row').content.firstElementChild.cloneNode(true);
      const label = found.get(id)?.name || row.original?.name || row.name;
      row.available = found.has(id);
      el.querySelector('strong').textContent = label;
      if (!row.available) el.querySelector('small').textContent = 'Missing from Alexa';
      else if (labels.get(label) > 1) el.querySelector('small').textContent = 'ID ending in ' + id.slice(-6);
      const checkbox = row.checkbox = el.querySelector('input[type=checkbox]');
      const field = row.field = el.querySelector('input[type=text]');
      field.setAttribute('aria-label', 'Switch name for ' + label);
      field.value = row.name;
      checkbox.onchange = () => { row.checked = checkbox.checked; void changed(); };
      field.oninput = () => { row.name = field.value; void changed(); };
      list.append(el);
    }
    byId('empty').hidden = !!found.size;
    byId('choices').hidden = !found.size;
    show('selection');
    void changed();
  }

  async function request(path, data) {
    if (busy) return;
    busy = true;
    revision++;
    hb.disableSaveButton();
    notice();
    byId('loading').lastChild.textContent = path === '/connect' ? ' Connecting to Alexa…' : ' Looking for plugs…';
    show('loading');
    try {
      let result = await hb.request(path, data);
      if (['address', 'expired', 'registration', 'restart'].includes(result.status)) {
        notice(messages[result.status]);
        result = await hb.request('/sign-in');
      }
      if (result.status === 'sign-in') {
        byId('address').value = '';
        byId('finish').hidden = true;
        byId('back').hidden = path !== '/sign-in' || !byId('rows').childElementCount;
        byId('amazon').href = result.url;
        show('signin');
      } else if (result.status === 'connected') {
        render(result);
      } else {
        notice(messages[result.status] || messages.network);
        byId('new-login').hidden = ['multiple', 'storage'].includes(result.status);
        show('recovery');
      }
    } catch {
      notice('Homebridge lost the connection. Reopen the plugin settings and try again.');
      show('recovery');
    } finally { busy = false; }
  }

  byId('amazon').onclick = () => {
    byId('finish').hidden = false;
    notice();
    hb.fixScrollHeight();
  };
  byId('finish').onsubmit = event => {
    event.preventDefault();
    const input = byId('address');
    const address = input.value.trim();
    input.value = '';
    try {
      const url = new URL(address);
      const codes = url.searchParams.getAll('openid.oa2.authorization_code');
      if (url.origin === 'https://www.amazon.com' && url.pathname === '/ap/maplanding'
          && !url.username && !url.password && codes.length === 1 && codes[0]) {
        // Only send the short-lived code. Discard the rest of the redirect in this frame.
        void request('/connect', { code: codes[0] });
        return;
      }
    } catch { /* A pasted password or unrelated URL stays in the browser. */ }
    notice(messages.address);
    input.focus();
  };
  byId('all').onchange = event => {
    for (const row of selection.values()) row.checked = event.target.checked;
    void changed();
  };
  byId('refresh').onclick = byId('retry').onclick = () => request('/refresh');
  byId('new-login').onclick = byId('reconnect').onclick = () => request('/sign-in');
  byId('back').onclick = () => {
    byId('address').value = '';
    notice();
    show('selection');
    void changed();
  };

  hb.addEventListener('ready', async () => {
    hb.disableSaveButton();
    try {
      const blocks = await hb.getPluginConfig();
      if (blocks.length > 1) { notice(messages.multiple); show(''); return; }
      original = blocks[0] || {};
      for (const plug of Array.isArray(original.plugs) ? original.plugs : []) {
        if (typeof plug?.name !== 'string' || typeof plug.endpointId !== 'string') continue;
        selection.set(plug.endpointId, { ...plug, checked: true, original: plug });
      }
      await request('/open');
    } catch {
      notice(messages.config);
      show('');
    }
  }, { once: true });
})();
