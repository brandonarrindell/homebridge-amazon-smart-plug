import assert from 'node:assert/strict';

export class SettingsPage {
  constructor({ page, origin, name }) {
    this.page = page;
    this.origin = origin;
    this.name = name;
    this.ui = page.frameLocator('iframe');
    this.save = page.getByRole('button', { name: 'Save', exact: true });
    this.signIn = this.ui.getByRole('link', { name: /sign in with amazon/i });
    this.connect = this.ui.getByRole('button', { name: 'Connect', exact: true });
    this.address = this.ui.getByLabel('Amazon return address');
  }

  async install() {
    const search = this.page.getByRole('textbox', { name: /Search for plugins/ });
    await search.fill(this.name);
    await search.press('Enter');
    await this.page.getByRole('button', { name: 'Install', exact: true }).click();
    await this.page.getByRole('button', { name: /^Install v/ }).first().click();
    await this.signIn.waitFor({ timeout: 30000 });
  }

  async open(ready = this.pick('Lamp')) {
    await this.page.goto(this.origin + '/plugins');
    await this.page.getByRole('button', { name: 'Plugin Config' }).click();
    await ready.waitFor();
  }

  async startSignIn() {
    const opening = this.page.waitForEvent('popup');
    await this.signIn.click();
    const tab = await opening;
    await tab.getByRole('heading', { name: 'Simulated Amazon sign-in' }).waitFor();
    assert.equal(new URL(tab.url()).origin, 'https://www.amazon.com');
    const returned = tab.waitForResponse(r => new URL(r.url()).pathname === '/ap/maplanding');
    await tab.getByRole('link', { name: 'Continue' }).click();
    assert.equal((await returned).status(), 404);
    this.landing = tab.url();
    await tab.close();
    assert.equal(await this.address.getAttribute('type'), 'password');
  }

  async finishSignIn() {
    await this.address.fill(this.landing);
    await this.connect.click();
    await this.pick('Lamp').waitFor();
  }

  pick(name) {
    return this.ui.getByRole('checkbox', { name, exact: true });
  }

  label(name) {
    return this.ui.getByRole('textbox', { name: 'Switch name for ' + name, exact: true });
  }

  async saveChanges() {
    const response = this.page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/config-editor/plugin/'));
    await this.save.click();
    assert.equal((await response).ok(), true);
    await this.page.locator('iframe').waitFor({ state: 'detached' });
  }
}
