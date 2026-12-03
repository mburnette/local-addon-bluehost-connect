'use strict';

/**
 * Mounts the renderer half in jsdom with the real @getflywheel/local-components and React 16 (the version Local
 * ships), stubbing only Electron and Local's renderer API. Catches bad imports/props before Local ever loads it.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { JSDOM } = require('jsdom');

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div><div id="popup-container"></div></body></html>', {
	pretendToBeVisual: true,
});
global.window = dom.window;
global.document = dom.window.document;
Object.defineProperty(global, 'navigator', { value: dom.window.navigator, configurable: true });
global.HTMLElement = dom.window.HTMLElement;
global.Element = dom.window.Element;
global.Node = dom.window.Node;
global.getComputedStyle = dom.window.getComputedStyle;
global.requestAnimationFrame = (cb) => setTimeout(cb, 0);
global.cancelAnimationFrame = (id) => clearTimeout(id);
global.MutationObserver = dom.window.MutationObserver;
global.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
// Remaining DOM constructors (HTMLCollection, NodeList, …) that react-modal and friends expect as globals.
Object.getOwnPropertyNames(dom.window)
	.filter((key) => /^[A-Z]/.test(key) && !(key in global))
	.forEach((key) => { global[key] = dom.window[key]; });

const { IPC } = require('../lib/constants');

let mainState;
let linkedSites = {};
let compareResult;
const ipcCalls = [];
const listeners = {};
const stubs = {
	electron: {
		ipcRenderer: {
			on: (ch, fn) => { (listeners[ch] = listeners[ch] || []).push(fn); },
			removeListener: (ch, fn) => { listeners[ch] = (listeners[ch] || []).filter((f) => f !== fn); },
		},
		shell: { openExternal() {} },
	},
	'@getflywheel/local/renderer': {
		ipcAsync: async (channel, ...args) => {
			ipcCalls.push([channel, ...args]);
			if (channel === IPC.GET_STATE) return mainState;
			if (channel === IPC.LINKED_SITES) return linkedSites;
			if (channel === IPC.LIST_SITES) {
				return [
					{ webroot: '/home2/exampleu/public_html', home: 'https://shop.example.com', label: 'shop.example.com', path: '~/public_html', domains: ['shop.example.com'], altDomains: ['abc.xyz.mybluehost.me'], isMain: true },
					{ webroot: '/home2/exampleu/staging', home: null, label: '~/staging', path: '~/staging', domains: [], altDomains: [], isMain: false },
				];
			}
			if (channel === IPC.GET_PUBLIC_KEY) return 'ssh-rsa AAAAB3Nza test';
			if (channel === IPC.COMPARE) return compareResult;
			if (channel === IPC.NEW_SITE_LOCATION) return { domain: `${args[0].toLowerCase()}.local`, sitePath: `~/Local Sites/${args[0].toLowerCase()}` };
			if (channel === IPC.PULL_NEW_SITE) return { domain: 'shop.local', sitePath: '~/Local Sites/shop' };
			return null;
		},
		confirm: async () => true,
	},
};
const originalLoad = Module._load;
Module._load = function load(request, ...rest) {
	if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
	return originalLoad.call(this, request, ...rest);
};

const React = require('react');
const ReactDOM = require('react-dom');
const { act } = require('react-dom/test-utils');

const registered = { content: {}, filters: {} };
const hooks = {
	addContent: (name, cb) => { (registered.content[name] = registered.content[name] || []).push(cb); },
	addFilter: (name, cb) => { (registered.filters[name] = registered.filters[name] || []).push(cb); },
};
require('../lib/renderer')({ React, ReactRouter: require('react-router-dom'), hooks });

const site = { id: 'site1', name: 'Shop Local', domain: 'shop.local' };

async function mount(element) {
	const root = document.getElementById('root');
	await act(async () => {
		ReactDOM.render(element, root);
	});
	// let ipcAsync promises and effects settle
	await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
	return root;
}

async function click(el) {
	await act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
	await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
}
const button = (root, text) => [...root.querySelectorAll('button')].find((b) => b.textContent === text && b.getAttribute('role') !== 'tab');
const tab = (root, text) => [...root.querySelectorAll('button[role="tab"]')].find((b) => b.textContent === text);

function toolsPanel() {
	const items = registered.filters.siteInfoToolsItem[0]([], { routeChildrenProps: { site, siteStatus: 'running' } });
	assert.equal(items.length, 1);
	return items[0].render();
}

/** Broadcasts a state change, as main does after linking/unlinking, and lets the marks catch up. */
async function stateChanged(newLinked) {
	linkedSites = newLinked;
	await act(async () => {
		(listeners[IPC.STATE_CHANGED] || []).forEach((fn) => fn({}, null));
		await new Promise((r) => setTimeout(r, 20));
	});
}

test.after(() => dom.window.close());

test.afterEach(async () => {
	await act(async () => { ReactDOM.unmountComponentAtNode(document.getElementById('root')); });
	document.getElementById('popup-container').innerHTML = '';
});

test('registers stylesheet, tools tab, header, create-site option and route hooks', () => {
	assert.equal(registered.content.stylesheets.length, 1);
	const options = registered.filters['CreateSite:RadioOptions'][0]({ 'add-site': { label: 'Create a new site' } });
	assert.deepEqual(Object.keys(options), ['add-site', 'bluehost-pull']);
	assert.equal(options['bluehost-pull'].label, 'Pull from Bluehost');
	const route = registered.content['routes[main]'][0]({});
	assert.equal(route.props.path, '/main/bluehost-pull');
	assert.equal(registered.filters.siteInfoToolsItem.length, 1);
	assert.equal(registered.content.SiteInfo_Top_TopRight.length, 1);
	const link = registered.content.stylesheets[0]();
	assert.match(link.props.href, /lib\/renderer\/styles\.css$/);
});

const typeInto = async (input, value) => act(async () => {
	Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, value);
	input.dispatchEvent(new window.Event('input', { bubbles: true }));
});
const fieldInput = (root, label) => [...root.querySelectorAll('.BHConnect_Field')]
	.find((f) => f.querySelector('.BHConnect_FieldLabel').textContent === label)
	.querySelector('input');

test('shows the shared-hosting SSH login when no account is connected', async () => {
	mainState = { account: null, link: null, publicKey: null, passwordAuthSupported: true, cloudHost: 'ssh.atomicsites.net' };
	const root = await mount(toolsPanel());
	assert.ok(tab(root, 'Shared hosting'));
	assert.ok(tab(root, 'Bluehost Cloud / SSH'));
	assert.match(root.textContent, /turn on Shell Access/);
	assert.ok(root.querySelector('input[type="password"]'), 'password input should be masked');
	assert.match(root.textContent, /Add Local's SSH key to the account/);

	await typeInto(fieldInput(root, 'Host'), 'example.com');
	await typeInto(fieldInput(root, 'Username'), 'exampleu');
	await typeInto(fieldInput(root, 'Password'), 'hunter2');
	ipcCalls.length = 0;
	await click(button(root, 'Connect account'));
	const { progressId, ...sent } = ipcCalls.find(([ch]) => ch === IPC.CONNECT_ACCOUNT)[1];
	assert.deepEqual(sent, { host: 'example.com', port: '22', username: 'exampleu', authType: 'password', password: 'hunter2', installKey: true });
	assert.match(progressId, /^link-/);
});

test('lists the account\'s WordPress sites once an account is connected', async () => {
	mainState = { account: { host: 'example.com', username: 'exampleu', authType: 'key' }, link: null, passwordAuthSupported: true };
	const root = await mount(toolsPanel());
	assert.match(root.textContent, /Connected as exampleu@example\.com/);
	const options = [...root.querySelectorAll('select option')].map((o) => o.textContent);
	assert.deepEqual(options, ['shop.example.com — ~/public_html', '~/staging']);
	assert.match(root.textContent, /Also remove Local's SSH key/);

	ipcCalls.length = 0;
	await click(button(root, 'Link Shop Local'));
	const { progressId, ...sent } = ipcCalls.find(([ch]) => ch === IPC.LINK_ACCOUNT_SITE)[1];
	assert.deepEqual(sent, {
		siteId: 'site1', webroot: '/home2/exampleu/public_html', label: 'shop.example.com', home: 'https://shop.example.com', altDomains: ['abc.xyz.mybluehost.me'],
	});
});

test('Bluehost Cloud tab defaults to the WP Cloud SSH host and Local\'s key', async () => {
	mainState = { account: null, link: null, passwordAuthSupported: true, cloudHost: 'ssh.atomicsites.net' };
	const root = await mount(toolsPanel());
	await click(tab(root, 'Bluehost Cloud / SSH'));
	assert.match(root.textContent, /Add SSH User/);
	assert.equal(fieldInput(root, 'Host').value, 'ssh.atomicsites.net');
	assert.equal(root.querySelector('textarea').value, 'ssh-rsa AAAAB3Nza test');
	assert.match(root.textContent, /globaluser-12345678/);
});

test('linked site shows destination details and pushes with the chosen options', async () => {
	mainState = {
		account: null,
		passwordAuthSupported: true,
		link: {
			mode: 'account', authType: 'key', label: 'shop.example.com', domain: 'shop.example.com',
			host: 'example.com', port: 22, username: 'exampleu', remotePath: '/home2/exampleu/public_html', nested: ['blog'],
		},
	};
	const root = await mount(toolsPanel());
	assert.match(root.textContent, /exampleu@example\.com/);
	assert.match(root.textContent, /\/home2\/exampleu\/public_html/);
	assert.match(root.textContent, /Other sites in subfolders: blog/);
	assert.match(root.textContent, /Purge Bluehost caches afterwards/);

	const pushButton = [...root.querySelectorAll('button')].find((b) => b.textContent === 'Push to Bluehost' && b.getAttribute('role') !== 'tab');
	ipcCalls.length = 0;
	await act(async () => { pushButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
	await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
	const push = ipcCalls.find(([ch]) => ch === IPC.PUSH);
	assert.ok(push, 'push IPC should be sent');
	assert.deepEqual(push[1], {
		siteId: 'site1',
		options: { files: true, database: true, deleteRemote: true, purgeCache: true },
	});
});

test('pull tab sends a pull with its own options', async () => {
	mainState = {
		account: null,
		link: { mode: 'manual', authType: 'key', host: '1.2.3.4', port: 22, username: 'abc', remotePath: '/x/public_html', domain: 'shop.example.com' },
	};
	const root = await mount(toolsPanel());
	const pullTab = [...root.querySelectorAll('button[role="tab"]')].find((b) => b.textContent === 'Pull from Bluehost');
	await act(async () => { pullTab.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
	assert.match(root.textContent, /Back up the Local database first/);
	assert.match(root.textContent, /Delete Local files that are not on Bluehost/);
	assert.doesNotMatch(root.textContent, /Purge Bluehost caches/);

	const pullButton = [...root.querySelectorAll('button')].find((b) => b.textContent === 'Pull from Bluehost' && b.getAttribute('role') !== 'tab');
	ipcCalls.length = 0;
	await act(async () => { pullButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
	await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
	const pull = ipcCalls.find(([ch]) => ch === IPC.PULL);
	assert.ok(pull, 'pull IPC should be sent');
	assert.deepEqual(pull[1], { siteId: 'site1', options: { files: true, database: true, backupLocal: true, deleteLocal: true } });
});

test('header buttons only appear for linked sites and open push/pull modals', async () => {
	mainState = { account: null, link: null };
	const root = await mount(registered.content.SiteInfo_Top_TopRight[0](site, 'running'));
	assert.equal(root.textContent, '');

	// Linking elsewhere (e.g. in the Tools tab) broadcasts a state change; the header picks it up.
	mainState = { account: null, link: { mode: 'manual', authType: 'password', host: 'h', username: 'u', port: 22, domain: 'shop.example.com' } };
	await act(async () => {
		listeners[IPC.STATE_CHANGED].forEach((fn) => fn({}, 'site1'));
		await new Promise((r) => setTimeout(r, 10));
	});
	const labels = [...root.querySelectorAll('button')].map((b) => b.textContent);
	assert.deepEqual(labels, ['Pull', 'Push']);

	await act(async () => { root.querySelectorAll('button')[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
	assert.match(document.body.textContent, /This overwrites the files and database of Shop Local in Local with shop\.example\.com/);
});

test('header shows progress and disables both buttons while a pull runs', async () => {
	mainState = { account: null, activity: 'pull', link: { mode: 'manual', authType: 'key', host: 'h', username: 'u', port: 22, domain: 'shop.example.com' } };
	const root = await mount(registered.content.SiteInfo_Top_TopRight[0](site, 'pulling'));
	const buttons = [...root.querySelectorAll('button')];
	assert.deepEqual(buttons.map((b) => b.textContent), ['Pulling…', 'Push']);
	// Local's buttons mark disabled state with aria-disabled and swallow clicks.
	assert.ok(buttons.every((b) => b.getAttribute('aria-disabled') === 'true'));
	await act(async () => { buttons[1].dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
	assert.doesNotMatch(document.body.textContent, /This overwrites/, 'no modal while a transfer is running');
});

test('compare view groups differences and syncs only the selected files', async () => {
	mainState = {
		account: null,
		link: { mode: 'account', authType: 'key', host: '1.2.3.4', port: 22, username: 'abc', remotePath: '/x/public_html', domain: 'shop.example.com' },
	};
	compareResult = {
		at: '2026-10-30T00:00:00Z',
		checksum: false,
		entries: [
			{ path: 'wp-content/themes/shop/style.css', type: 'file', status: 'changed', local: { size: 2048, mtime: 1790000000 }, remote: { size: 1900, mtime: 1780000000 }, newer: 'local' },
			{ path: 'wp-content/plugins/new/new.php', type: 'file', status: 'local-only', local: { size: 10, mtime: 1790000000 }, remote: null, newer: null },
			{ path: 'wp-content/uploads/2026/10/photo.jpg', type: 'file', status: 'remote-only', local: null, remote: { size: 3 * 1024 * 1024, mtime: 1790000000 }, newer: null },
		],
	};
	const root = await mount(toolsPanel());
	await click(tab(root, 'Compare & sync files'));
	ipcCalls.length = 0;
	await click(button(root, 'Compare with Bluehost'));
	assert.deepEqual(ipcCalls[0], [IPC.COMPARE, { siteId: 'site1', checksum: false }]);
	assert.match(root.textContent, /1 different on each side · 1 only in local · 1 only on bluehost/);
	assert.match(root.textContent, /Newer in Local/);
	assert.match(root.textContent, /3\.0 MB/);

	// Filter narrows the list
	const filter = root.querySelector('.BHConnect_Filter input');
	await act(async () => {
		const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
		setter.call(filter, 'themes');
		filter.dispatchEvent(new window.Event('input', { bubbles: true }));
	});
	assert.equal(root.querySelectorAll('.BHConnect_FileRow').length, 1);
	await act(async () => {
		const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
		setter.call(filter, '');
		filter.dispatchEvent(new window.Event('input', { bubbles: true }));
	});

	// Select the changed theme file and the remote-only upload, then push them
	const rows = [...root.querySelectorAll('.BHConnect_FileRow input')];
	await click(rows[0]);
	await click(rows[2]);
	assert.match(root.textContent, /2 selected/);
	ipcCalls.length = 0;
	await click(button(root, 'Push selected'));
	const push = ipcCalls.find(([ch]) => ch === IPC.PUSH);
	assert.deepEqual(push[1], {
		siteId: 'site1',
		options: { fileList: ['wp-content/themes/shop/style.css', 'wp-content/uploads/2026/10/photo.jpg'], purgeCache: true },
	});
	assert.ok(ipcCalls.some(([ch]) => ch === IPC.COMPARE), 'compares again after syncing');
});

test('create-site page pulls a Bluehost site into a new Local site', async () => {
	mainState = { account: { host: 'example.com', username: 'exampleu', authType: 'key' }, link: null, passwordAuthSupported: true };
	const history = { pushed: [], push(p) { this.pushed.push(p); } };
	const route = registered.content['routes[main]'][0]({});
	const root = await mount(route.props.render({ history }));
	await act(async () => { await new Promise((r) => setTimeout(r, 250)); });

	assert.match(root.textContent, /Pull from Bluehost/);
	const nameInput = root.querySelector('input');
	assert.equal(nameInput.value, 'shop.example.com', 'defaults to the selected site');
	assert.match(root.textContent, /shop\.example\.com\.local · ~\/Local Sites\/shop\.example\.com/);

	ipcCalls.length = 0;
	await click(button(root, 'Create site & pull'));
	const { siteName, source } = ipcCalls.find(([ch]) => ch === IPC.PULL_NEW_SITE)[1];
	const { progressId, ...rest } = source;
	assert.equal(siteName, 'shop.example.com');
	assert.deepEqual(rest, { kind: 'account', webroot: '/home2/exampleu/public_html', label: 'shop.example.com', home: 'https://shop.example.com', altDomains: ['abc.xyz.mybluehost.me'] });
	assert.match(progressId, /^link-/, 'lets the main process stream progress back to this form');
	assert.match(root.textContent, /Creating shop\.example\.com at shop\.local/);

	await click(button(root, '← Back'));
	assert.deepEqual(history.pushed, ['/main/create-site']);
});

test('shows an available update and installs it through the main process', async () => {
	const update = { name: 'ConnectLocal for Bluehost', current: '0.1.0', latest: '0.2.0', releaseUrl: 'https://github.com/x/y/releases/tag/v0.2.0', devInstall: false, checking: false, installing: false, installed: false, error: null };
	mainState = { account: null, link: null, activity: null, publicKey: null, passwordAuthSupported: true, update };
	ipcCalls.length = 0;
	const root = await mount(toolsPanel());
	assert.match(root.textContent, /ConnectLocal for Bluehost 0\.2\.0 is available\. You have 0\.1\.0\./);
	await click(button(root, 'Update'));
	assert.ok(ipcCalls.some(([channel]) => channel === IPC.INSTALL_UPDATE));

	mainState = { ...mainState, update: { ...update, installed: true } };
	await act(async () => { (listeners[IPC.STATE_CHANGED] || []).forEach((fn) => fn({}, null)); });
	await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
	assert.match(root.textContent, /0\.2\.0 is installed\. Restart Local/);
	await click(button(root, 'Restart Local'));
	assert.ok(ipcCalls.some(([channel]) => channel === IPC.RESTART_LOCAL));
});

test('a development copy shows the update but no Update button, and the footer can check manually', async () => {
	const update = { name: 'ConnectLocal for Bluehost', current: '0.1.0', latest: null, releaseUrl: null, devInstall: true, checking: false, installing: false, installed: false, error: null };
	mainState = { account: null, link: null, activity: null, publicKey: null, passwordAuthSupported: true, update: { ...update, latest: '0.2.0' } };
	let root = await mount(toolsPanel());
	assert.match(root.textContent, /linked from a development folder/);
	assert.equal(button(root, 'Update'), undefined);
	await act(async () => { ReactDOM.unmountComponentAtNode(root); });

	mainState = { ...mainState, update };
	ipcCalls.length = 0;
	root = await mount(toolsPanel());
	assert.match(root.textContent, /ConnectLocal for Bluehost 0\.1\.0/);
	await click(button(root, 'Check for updates'));
	assert.ok(ipcCalls.some(([channel]) => channel === IPC.CHECK_UPDATE));
	assert.match(root.textContent, /You have the latest version\./);
});

test('tools tab entry shows a check only while the site is linked', async () => {
	await stateChanged({});
	const items = registered.filters.siteInfoToolsItem[0]([], { routeChildrenProps: { site, siteStatus: 'running' } });
	const root = await mount(items[0].menuItem);
	assert.equal(root.textContent, 'Bluehost');
	assert.ok(!root.querySelector('.BHConnect_LinkedCheck'));
	await stateChanged({ site1: 'shop.example.com' });
	assert.ok(root.querySelector('.BHConnect_LinkedCheck'), 'check appears once linked');
	await stateChanged({});
	assert.ok(!root.querySelector('.BHConnect_LinkedCheck'), 'check goes away on unlink');
});

test('sites list gets a logo mark that shares one strip with other ConnectLocal add-ons', async () => {
	const sidebar = document.createElement('nav');
	sidebar.innerHTML = ['site1', 'site2'].map((id) => `<a class="TID_SiteListSite" data-site-id="${id}">`
		+ `<span class="icon"></span><span class="TID_SiteListSite_Span_SiteName">${id}</span><time>Oct 27</time></a>`).join('');
	document.body.appendChild(sidebar);
	const row = (id) => sidebar.querySelector(`[data-site-id="${id}"]`);
	const hosts = (id) => [...row(id).querySelectorAll('[data-connectlocal-host]')].map((m) => m.getAttribute('data-connectlocal-host'));
	try {
		// Another add-on (Kinsta) already marked site1; ours must join its strip in alphabetical order.
		const strip = document.createElement('span');
		strip.setAttribute('data-connectlocal-marks', '');
		const other = document.createElement('span');
		other.setAttribute('data-connectlocal-host', 'kinsta');
		strip.appendChild(other);
		row('site1').insertBefore(strip, row('site1').querySelector('time'));

		await stateChanged({ site1: 'shop.example.com', site2: null });
		assert.deepEqual(hosts('site1'), ['bluehost', 'kinsta']);
		assert.deepEqual(hosts('site2'), ['bluehost']);
		assert.equal(row('site1').querySelectorAll('[data-connectlocal-marks]').length, 1, 'one strip per row');
		const mark = row('site1').querySelector('[data-connectlocal-host="bluehost"]');
		assert.equal(mark.title, 'Linked to Bluehost (shop.example.com)');
		assert.match(mark.style.backgroundImage, /data:image\/svg\+xml/);
		// Strip sits right after the site name, before Local's own extras.
		assert.equal(row('site2').querySelector('.TID_SiteListSite_Span_SiteName').nextSibling.hasAttribute('data-connectlocal-marks'), true);

		// Rows Local renders later are picked up by the observer.
		sidebar.insertAdjacentHTML('beforeend', '<a class="TID_SiteListSite" data-site-id="site3"><span class="TID_SiteListSite_Span_SiteName">site3</span></a>');
		await stateChanged({ site1: 'shop.example.com', site2: null, site3: null });
		assert.deepEqual(hosts('site3'), ['bluehost']);

		// Unlinking removes only our mark; an emptied strip goes too.
		await stateChanged({});
		assert.deepEqual(hosts('site1'), ['kinsta']);
		assert.equal(row('site2').querySelector('[data-connectlocal-marks]'), null);
	} finally {
		sidebar.remove();
	}
});
