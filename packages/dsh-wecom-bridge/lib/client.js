/**
 * WeCom bridge configuration page (browser half).
 *
 * Registers into `plugins.bundle.config` under the package name, so the
 * bundle's page in Plugins shows the QR-code onboarding and the manual
 * BotID/Secret form between its description and its rows. Loading this file
 * only registers the lazy factory; the stylesheet, the slot registration and
 * every listener are created inside `apply`.
 *
 * All state lives on the Host: the component only calls the plugin's own
 * `/plugins/wecom-bridge/*` routes. No Harness Client package is imported.
 */
window.__ModuleLoader__.load({
	id: 'dsh-wecom-bridge',
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
		const React = require('react');
		const h = React.createElement;

		const PLUGIN_ID = 'dsh-wecom-bridge';
		const CONFIG_SLOT = 'plugins.bundle.config';
		const API = '/plugins/wecom-bridge/';
		const STYLE_ID = PLUGIN_ID + '/style.css';
		const POLL_MS = 3000;

		const COPY = {
			zh: {
				title: '企业微信桥接配置',
				qrTab: '扫码配置',
				manualTab: '手动填写 BotID',
				qrHelp: '点击获取二维码，用企业微信 App 扫码并确认「一键创建智能机器人」，凭证会自动写入。',
				getQr: '获取二维码',
				refreshQr: '重新获取二维码',
				openPage: '打开授权页',
				copyLink: '复制授权链接',
				copied: '链接已复制',
				waiting: '等待扫码授权…（5 分钟内有效）',
				qrExpired: '二维码已过期，请重新获取',
				qrSuccess: '扫码成功，已自动写入 BotID 与 Secret',
				qrNoImage: '二维码生成失败，请点击「打开授权页」或复制授权链接。',
				manualHelp: '在企微管理后台创建 API 模式（长连接）机器人，复制 BotID 和 Secret 填到这里。',
				botId: 'BotID',
				secret: 'Secret',
				secretRef: 'Secret 凭据名（环境变量名）',
				secretHint: 'Secret 存入凭据库，不会写进配置文件。',
				save: '保存并连接',
				clear: '清除配置',
				reconnect: '重新连接',
				stateTitle: '连接状态',
				stateConnected: '已订阅',
				stateWaiting: '未连接',
				bindings: '已绑定会话',
				secretSet: '已配置 Secret',
				secretMissing: '未配置 Secret',
				current: '当前 BotID',
				statusOk: '已保存，正在重新连接。',
				statusCleared: '配置已清除。',
				statusReconnect: '已触发重新连接。',
				loading: '正在加载…'
			},
			en: {
				title: 'WeCom bridge configuration',
				qrTab: 'Scan QR code',
				manualTab: 'Enter BotID',
				qrHelp: 'Get a QR code, scan it with the WeCom app and confirm creating the bot. Credentials are saved automatically.',
				getQr: 'Get QR code',
				refreshQr: 'Get a new QR code',
				openPage: 'Open authorization page',
				copyLink: 'Copy authorization link',
				copied: 'Link copied',
				waiting: 'Waiting for authorization… (valid for 5 minutes)',
				qrExpired: 'QR code expired, get a new one',
				qrSuccess: 'Scan succeeded; BotID and Secret were saved',
				qrNoImage: 'Could not draw a QR code; use the authorization page or copy the link.',
				manualHelp: 'Create an API-mode (long connection) bot in the WeCom admin console, then paste its BotID and Secret.',
				botId: 'BotID',
				secret: 'Secret',
				secretRef: 'Secret credential name (environment variable)',
				secretHint: 'The Secret goes into the credential store, never into a config file.',
				save: 'Save and connect',
				clear: 'Clear configuration',
				reconnect: 'Reconnect',
				stateTitle: 'Connection',
				stateConnected: 'subscribed',
				stateWaiting: 'not connected',
				bindings: 'bound chats',
				secretSet: 'Secret configured',
				secretMissing: 'Secret missing',
				current: 'Current BotID',
				statusOk: 'Saved; reconnecting.',
				statusCleared: 'Configuration cleared.',
				statusReconnect: 'Reconnect requested.',
				loading: 'Loading…'
			}
		};

		const STYLES = [
			'[data-dsh-wecom-bridge]{color:var(--dsw-alias-label-primary,#111);font:inherit;line-height:1.45;box-sizing:border-box}',
			'[data-dsh-wecom-bridge] *{box-sizing:border-box}',
			'[data-dsh-wecom-bridge].dsh-wb{padding:14px 16px;margin:0 0 12px;border:1px solid var(--dsw-alias-border-l2,#e5e5e5);border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-layer-1,#fff)}',
			'[data-dsh-wecom-bridge] .dsh-wb-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:10px}',
			'[data-dsh-wecom-bridge] .dsh-wb-title{font-weight:600;font-size:13px}',
			'[data-dsh-wecom-bridge] .dsh-wb-pill{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:99px;font-size:11px;border:1px solid var(--dsw-alias-border-l2,#e5e5e5);color:var(--dsw-alias-label-secondary,#666)}',
			'[data-dsh-wecom-bridge] .dsh-wb-pill[data-on=true]{color:var(--dsw-alias-state-business-primary,#4c6ef5);border-color:var(--dsw-alias-state-business-primary,#4c6ef5)}',
			'[data-dsh-wecom-bridge] .dsh-wb-tabs{display:flex;gap:6px;margin-bottom:12px}',
			'[data-dsh-wecom-bridge] .dsh-wb-tab{padding:5px 10px;border-radius:6px;font-size:12px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary,#666);cursor:pointer}',
			'[data-dsh-wecom-bridge] .dsh-wb-tab[aria-selected=true]{border-color:var(--dsw-alias-border-l2,#e5e5e5);background:var(--dsw-alias-bg-layer-2,#f7f7f7);color:var(--dsw-alias-label-primary,#111)}',
			'[data-dsh-wecom-bridge] .dsh-wb-help{font-size:12px;color:var(--dsw-alias-label-secondary,#666);margin:0 0 10px}',
			'[data-dsh-wecom-bridge] .dsh-wb-actions{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0}',
			'[data-dsh-wecom-bridge] .dsh-wb-btn{padding:6px 12px;border-radius:6px;font-size:12px;cursor:pointer;border:1px solid var(--dsw-alias-border-l2,#e5e5e5);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111)}',
			'[data-dsh-wecom-bridge] .dsh-wb-btn:disabled{opacity:.5;cursor:default}',
			'[data-dsh-wecom-bridge] .dsh-wb-btn[data-primary=true]{background:var(--dsw-alias-state-business-primary,#4c6ef5);border-color:var(--dsw-alias-state-business-primary,#4c6ef5);color:#fff}',
			'[data-dsh-wecom-bridge] .dsh-wb-btn[data-danger=true]{color:var(--dsw-alias-state-danger,#d64545)}',
			'[data-dsh-wecom-bridge] .dsh-wb-link{font-size:12px;color:var(--dsw-alias-state-business-primary,#4c6ef5);text-decoration:none}',
			'[data-dsh-wecom-bridge] .dsh-wb-qr{display:flex;gap:14px;align-items:flex-start;flex-wrap:wrap;margin:12px 0}',
			'[data-dsh-wecom-bridge] .dsh-wb-qr svg{width:180px;height:180px;border:1px solid var(--dsw-alias-border-l2,#e5e5e5);border-radius:8px;background:#fff}',
			'[data-dsh-wecom-bridge] .dsh-wb-qr-side{display:flex;flex-direction:column;gap:8px;font-size:12px;max-width:340px}',
			'[data-dsh-wecom-bridge] .dsh-wb-url{word-break:break-all;font-size:11px;color:var(--dsw-alias-label-secondary,#666)}',
			'[data-dsh-wecom-bridge] .dsh-wb-field{display:flex;flex-direction:column;gap:4px;margin-bottom:10px;font-size:12px}',
			'[data-dsh-wecom-bridge] .dsh-wb-input{padding:7px 9px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,#e5e5e5);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111);font:inherit;font-size:12px;width:100%;max-width:420px}',
			'[data-dsh-wecom-bridge] .dsh-wb-input:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4c6ef5);outline-offset:1px}',
			'[data-dsh-wecom-bridge] .dsh-wb-state{border-top:1px solid var(--dsw-alias-border-l2,#e5e5e5);margin-top:12px;padding-top:10px;display:flex;flex-wrap:wrap;gap:6px 18px;font-size:11px;color:var(--dsw-alias-label-secondary,#666)}',
			'[data-dsh-wecom-bridge] .dsh-wb-note{margin-top:8px;font-size:12px;color:var(--dsw-alias-state-business-primary,#4c6ef5)}',
			'[data-dsh-wecom-bridge] .dsh-wb-error{margin-top:8px;font-size:12px;color:var(--dsw-alias-state-danger,#d64545)}'
		];

		function mountStyles() {
			if (document.querySelector('style[data-plugin-css=' + JSON.stringify(STYLE_ID) + ']') !== null) return function () {};
			const tag = document.createElement('style');
			tag.setAttribute('data-plugin-css', STYLE_ID);
			tag.textContent = STYLES.join('\n');
			document.head.appendChild(tag);
			return function () { tag.remove(); };
		}

		function language(ctx) {
			try {
				const snapshot = ctx.locale && ctx.locale.getSnapshot && ctx.locale.getSnapshot();
				const active = snapshot && (snapshot.active || snapshot.locale || snapshot.language);
				if (typeof active === 'string' && active !== '') return active.toLowerCase();
			} catch (error) { /* locale not composed */ }
			try { return String(navigator.language || 'en').toLowerCase(); } catch (error) { return 'en'; }
		}

		async function api(path, options) {
			const response = await fetch(API + path, Object.assign({ credentials: 'same-origin' }, options || {}));
			let body;
			try { body = await response.json(); } catch (error) { body = {}; }
			if (!response.ok) throw new Error(body.error || ('HTTP ' + String(response.status)));
			return body;
		}

		function createConfigPage(ctx) {
			const copy = COPY[language(ctx).startsWith('zh') ? 'zh' : 'en'];
			const t = function (key) { return copy[key] || key; };
			const errText = function (e) { return String(e.message || e); };
			const sameStatus = function (a, b) {
				if (!a || !b) return false;
				for (const key of Object.keys(b)) if (key !== 'diagnostics' && a[key] !== b[key]) return false;
				return true;
			};
			return function ConfigPage(props) {
				if (props && props.view === 'summary') return null;
				const [status, setStatus] = React.useState(null);
				const [mode, setMode] = React.useState('qr');
				const [botId, setBotId] = React.useState('');
				const [secret, setSecret] = React.useState('');
				const [secretRef, setSecretRef] = React.useState('WECOM_BOT_SECRET');
				const [qr, setQr] = React.useState(null);
				const [busy, setBusy] = React.useState(false);
				const [notice, setNotice] = React.useState('');
				const [error, setError] = React.useState('');
				const poll = React.useRef(0);
				const stopPolling = function () {
					if (poll.current) clearInterval(poll.current);
					poll.current = 0;
				};
				const runAction = async function (fn, clearNotice) {
					setBusy(true); setError('');
					if (clearNotice) setNotice('');
					try { await fn(); } catch (e) { setError(errText(e)); }
					finally { setBusy(false); }
				};

				const refresh = async function () {
					try {
						const next = await api('config');
						setStatus(function (prev) { return sameStatus(prev, next) ? prev : next; });
						if (typeof next.botId === 'string' && next.botId !== '') setBotId(next.botId);
						if (typeof next.secretRef === 'string' && next.secretRef !== '') setSecretRef(next.secretRef);
					} catch (e) { setError(errText(e)); }
				};

				React.useEffect(function () {
					void refresh();
					return stopPolling;
				}, []);

				function startPolling(scode) {
					stopPolling();
					poll.current = setInterval(async function () {
						try {
							const result = await api('qrcode/poll?scode=' + encodeURIComponent(scode));
							if (result.status === 'success') {
								stopPolling();
								setQr(null); setNotice(t('qrSuccess')); void refresh();
							} else if (result.status === 'expired' || result.status === 'failed') {
								stopPolling();
								setQr(null); setNotice(t('qrExpired'));
							}
						} catch (e) { setError(errText(e)); }
					}, POLL_MS);
				}

				const startQr = function () {
					stopPolling();
					return runAction(async function () {
						const result = await api('qrcode/start');
						setQr(result);
						startPolling(result.scode);
					}, true);
				};

				const saveManual = function () {
					return runAction(async function () {
						await api('config', {
							method: 'POST',
							headers: { 'content-type': 'application/json' },
							body: JSON.stringify({ botId: botId, secret: secret, secretRef: secretRef })
						});
						setSecret(''); setNotice(t('statusOk')); void refresh();
					}, true);
				};

				const clearConfig = function () {
					return runAction(async function () {
						await api('config', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clear: true }) });
						setBotId(''); setSecret(''); setQr(null); stopPolling();
						setNotice(t('statusCleared')); void refresh();
					}, true);
				};

				const reconnect = function () {
					return runAction(async function () {
						await api('reconnect', { method: 'POST' });
						setNotice(t('statusReconnect')); void refresh();
					});
				};

				const copyLink = async function () {
					if (!qr || !qr.authUrl) return;
					try { await navigator.clipboard.writeText(qr.authUrl); setNotice(t('copied')); }
					catch (e) { setError(errText(e)); }
				};

				const children = [];
				children.push(h('div', { className: 'dsh-wb-head', key: 'head' }, [
					h('span', { className: 'dsh-wb-title', key: 'title' }, t('title')),
					h('span', {
						className: 'dsh-wb-pill', key: 'pill', 'data-on': status && status.authenticated ? 'true' : 'false'
					}, status && status.authenticated ? t('stateConnected') : t('stateWaiting'))
				]));
				children.push(h('div', { className: 'dsh-wb-tabs', key: 'tabs', role: 'tablist' }, [
					h('button', {
						key: 'qr', type: 'button', role: 'tab', className: 'dsh-wb-tab',
						'aria-selected': mode === 'qr' ? 'true' : 'false', onClick: function () { setMode('qr'); }
					}, t('qrTab')),
					h('button', {
						key: 'manual', type: 'button', role: 'tab', className: 'dsh-wb-tab',
						'aria-selected': mode === 'manual' ? 'true' : 'false', onClick: function () { setMode('manual'); }
					}, t('manualTab'))
				]));

				if (mode === 'qr') {
					children.push(h('p', { className: 'dsh-wb-help', key: 'qr-help' }, t('qrHelp')));
					const actions = [h('button', {
						key: 'start', type: 'button', className: 'dsh-wb-btn', 'data-primary': 'true',
						disabled: busy, onClick: function () { void startQr(); }
					}, qr ? t('refreshQr') : t('getQr'))];
					if (qr && qr.qrPage) actions.push(h('a', {
						key: 'page', className: 'dsh-wb-btn', href: qr.qrPage, target: '_blank', rel: 'noopener noreferrer'
					}, t('openPage')));
					if (qr && qr.authUrl) actions.push(h('button', {
						key: 'copy', type: 'button', className: 'dsh-wb-btn', onClick: function () { void copyLink(); }
					}, t('copyLink')));
					children.push(h('div', { className: 'dsh-wb-actions', key: 'qr-actions' }, actions));
					if (qr) {
						const side = [
							h('span', { key: 'waiting' }, t('waiting')),
							h('span', { className: 'dsh-wb-url', key: 'url' }, qr.authUrl),
							h('a', { key: 'link', className: 'dsh-wb-link', href: qr.authUrl, target: '_blank', rel: 'noopener noreferrer' }, qr.authUrl)
						];
						if (!qr.qrSvg) side.push(h('span', { key: 'noimg' }, t('qrNoImage')));
						children.push(h('div', { className: 'dsh-wb-qr', key: 'qr' }, [
							qr.qrSvg ? h('div', { key: 'svg', dangerouslySetInnerHTML: { __html: qr.qrSvg } }) : null,
							h('div', { className: 'dsh-wb-qr-side', key: 'side' }, side)
						]));
					}
				} else {
					children.push(h('p', { className: 'dsh-wb-help', key: 'manual-help' }, t('manualHelp')));
					children.push(h('label', { className: 'dsh-wb-field', key: 'bot' }, [
						h('span', { key: 'label' }, t('botId')),
						h('input', {
							key: 'input', className: 'dsh-wb-input', value: botId, placeholder: 'BOT_ID',
							onChange: function (event) { setBotId(event.target.value); }
						})
					]));
					children.push(h('label', { className: 'dsh-wb-field', key: 'secret' }, [
						h('span', { key: 'label' }, t('secret')),
						h('input', {
							key: 'input', className: 'dsh-wb-input', type: 'password', value: secret,
							placeholder: status && status.secretConfigured ? '••••••••' : 'SECRET',
							onChange: function (event) { setSecret(event.target.value); }
						})
					]));
					children.push(h('label', { className: 'dsh-wb-field', key: 'ref' }, [
						h('span', { key: 'label' }, t('secretRef')),
						h('input', {
							key: 'input', className: 'dsh-wb-input', value: secretRef,
							onChange: function (event) { setSecretRef(event.target.value); }
						})
					]));
					children.push(h('p', { className: 'dsh-wb-help', key: 'hint' }, t('secretHint')));
					children.push(h('div', { className: 'dsh-wb-actions', key: 'manual-actions' }, [
						h('button', {
							key: 'save', type: 'button', className: 'dsh-wb-btn', 'data-primary': 'true',
							disabled: busy || botId.trim() === '', onClick: function () { void saveManual(); }
						}, t('save')),
						h('button', { key: 'reconnect', type: 'button', className: 'dsh-wb-btn', disabled: busy, onClick: function () { void reconnect(); } }, t('reconnect')),
						h('button', { key: 'clear', type: 'button', className: 'dsh-wb-btn', 'data-danger': 'true', disabled: busy, onClick: function () { void clearConfig(); } }, t('clear'))
					]));
				}

				children.push(h('div', { className: 'dsh-wb-state', key: 'state' }, status ? [
					h('span', { key: 'bot' }, t('current') + ': ' + (status.botId || '—')),
					h('span', { key: 'secret' }, status.secretConfigured ? t('secretSet') : t('secretMissing')),
					h('span', { key: 'bindings' }, t('bindings') + ': ' + String(status.bindings)),
					h('span', { key: 'detail' }, status.detail || t('loading')),
					status.transport ? h('span', { key: 'transport' }, 'WS: ' + status.transport) : null,
					status.lastError ? h('span', { key: 'lastError' }, status.lastError) : null
				] : [h('span', { key: 'loading' }, t('loading'))]));
				if (notice) children.push(h('div', { className: 'dsh-wb-note', key: 'note', role: 'status' }, notice));
				if (error) children.push(h('div', { className: 'dsh-wb-error', key: 'error', role: 'alert' }, error));
				return h('div', { className: 'dsh-wb', 'data-dsh-wecom-bridge': 'config' }, children);
			};
		}

		const inject = ['slots'];

		function apply(ctx) {
			ctx.effect(mountStyles, PLUGIN_ID + ': styles');
			const ConfigPage = createConfigPage(ctx);
			ctx.effect(function () {
				try {
					return ctx.slots.inject(CONFIG_SLOT, function () {
						return ctx.slots.register({ name: CONFIG_SLOT, key: PLUGIN_ID }, ConfigPage);
					});
				} catch (error) {
					console.warn(PLUGIN_ID + ': config page registration failed', error);
					return function () {};
				}
			}, PLUGIN_ID + ': config page');
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
