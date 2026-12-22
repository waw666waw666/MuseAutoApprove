// ==UserScript==
// @name         Muse 自动审批 + 自动填密码
// @namespace    https://github.com/waw666waw666/MuseAutoApprove
// @version      8.0.9
// @description  Muse 自动审批 + 自动填密码（协议优先 + DOM 兜底；跨会话密码卡静默入库）
// @author       waw666waw666
// @match        *://muse.ai/*
// @match        *://*.muse.ai/*
// @run-at       document-start
// @grant        unsafeWindow
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @license      MIT
// @updateURL    https://raw.githubusercontent.com/waw666waw666/MuseAutoApprove/main/muse-auto-approve.user.js
// @downloadURL  https://raw.githubusercontent.com/waw666waw666/MuseAutoApprove/main/muse-auto-approve.user.js
// ==/UserScript==

(function () {
    'use strict';

    // 免责声明：本脚本仅用于个人工作流自动化提效研究，因自动化操作引发的账号封禁、限制或数据变动等风险均由使用者自行承担。
    const VERSION = '8.0.9';
    const TAG = '[Muse自动审批]';
    const win = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    const doc = win.document || document;

    // 1. 严格域名拦截：仅允许 muse.ai 及其子域名，绝不误伤任何第三方站点
    const hostname = (win.location && win.location.hostname ? win.location.hostname : '').toLowerCase();
    if (hostname !== 'muse.ai' && !hostname.endsWith('.muse.ai')) {
        return;
    }

    const isTop = (() => {
        try { return win.self === win.top; } catch (e) { return false; }
    })();

    // 2. 全局跨实例共享状态与代际号（防止重复注入或热重载导致并发重批）
    const G = (win.__museAutoApproveGlobal = win.__museAutoApproveGlobal || {
        gen: 0,
        activeTeardown: null,
        shadowRefs: new Set(),
        onShadowAttached: null,
        // RPC 共享状态（第一引擎）
        ctx: null,
        rpcCandidates: [],
        scanAt: 0,
        scanRes: null,
        rpcReady: false,
        rpcStatusReason: '正在连接审批协议通道...',
        rpcLastError: null,        // { category, reason, raw, at, count, nextRetryMs }
        inFlight: new Map(),       // 正在请求审批的 approval_id -> 开始时间（发请求前占坑防重；v7.2.0 起带时间戳供清道夫回收）
        seen: new Map(),           // 已批准的 approval_id -> timestamp
        failState: new Map(),      // approval_id -> { count, nextTryAt }
        pendingVerify: new Map(),  // v7.2.0 对账中：approval_id -> { at, title, decision, uncertain }
        domSkipLog: [],            // v7.2.0 漏批原因：{ text, reason, at }（最近 30 条）
        lastRpcApproveAt: 0,
        rpcLog: [],
        domLog: [],
        bannerShown: false,
    });

    // 与旧版共享全局对象时也补齐连接中状态字段。
    if (typeof G.rpcConnecting !== 'boolean') G.rpcConnecting = false;
    if (typeof G.rpcConnectingSince !== 'number') G.rpcConnectingSince = 0;
    if (typeof G.rpcReconnectAttempts !== 'number') G.rpcReconnectAttempts = 0;
    if (typeof G.rpcMissingSince !== 'number') G.rpcMissingSince = 0;
    if (typeof G.rpcUncertainUntil !== 'number') G.rpcUncertainUntil = 0;
    if (!(G.pendingVerify instanceof Map)) G.pendingVerify = new Map();
    if (!Array.isArray(G.domSkipLog)) G.domSkipLog = [];
    // v7.2.0：inFlight 升级为带时间戳的 Map；老实例遗留的 Set 在此迁移
    if (G.inFlight && !(G.inFlight instanceof Map) && typeof G.inFlight.forEach === 'function') {
        const migrated = new Map();
        G.inFlight.forEach((id) => migrated.set(id, Date.now()));
        G.inFlight = migrated;
    }

    // 若旧实例仍在运行，优雅清理旧实例自己的句柄（不破坏新实例）
    if (typeof G.activeTeardown === 'function') {
        try { G.activeTeardown(); } catch (e) {}
    }
    const myGen = ++G.gen;
    // 阻断旧版 v2.4.0 独立填密脚本在 document-idle 再次自启，避免两个实例同时写保险库。
    try { win.__MUSE_RPC_CRED_LOADED__ = true; } catch (e) {}
    let shadowHookOriginal = null;
    let shadowHookPatched = null;
    let shadowAttachedHook = null;
    const previousShadowAttachedHook = G.onShadowAttached;

    // 3. 捕获后续 ShadowRoot 引用，但保留页面声明的 open/closed 模式。
    const elemProto = win.Element && win.Element.prototype;
    if (elemProto && typeof elemProto.attachShadow === 'function' && !elemProto.attachShadow.__museAAHooked) {
        const origAttachShadow = elemProto.attachShadow;
        const patchedAttachShadow = function (init) {
            const root = origAttachShadow.call(this, init);
            try {
                G.shadowRefs.add(typeof WeakRef !== 'undefined' ? new WeakRef(root) : root);
                if (typeof G.onShadowAttached === 'function') G.onShadowAttached(root);
            } catch (e) {}
            return root;
        };
        patchedAttachShadow.__museAAHooked = true;
        patchedAttachShadow.__museAAOwnerGen = myGen;
        shadowHookOriginal = origAttachShadow;
        shadowHookPatched = patchedAttachShadow;
        elemProto.attachShadow = patchedAttachShadow;
    }

    // 4. 配置持久化与 v6.3/v6.4 旧版平滑迁移
    const STORAGE_KEY = 'muse_auto_approve_v7';
    const LEGACY_KEYS = {
        enabled: 'muse_tm_enabled_v63',
        count: 'muse_tm_count_v63',
        pos: 'muse_tm_pos_v63',
        rpcCfg: 'musePermCfg',
    };

    const loadState = () => {
        const defaults = {
            enabled: true,
            count: 0,
            rpcCount: 0,
            domCount: 0,
            lastRpcApprovedAt: 0,
            lastRpcApprovedLabel: '',
            pos: null,
            decision: 'allow_always',
            rpcIntervalMs: 1200,
            domIntervalMs: 1200,
            autoFillPassword: '',
            autoFillAccount: '',
            pwAutoSubmit: true,
            pwVaultOnly: true,
            pwFillCount: 0,
        };
        try {
            const raw = win.localStorage.getItem(STORAGE_KEY);
            if (raw) {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object') {
                    return { ...defaults, ...parsed };
                }
            }
            // 平滑迁移旧版状态、计数与胶囊位置
            const oldEnabled = win.localStorage.getItem(LEGACY_KEYS.enabled);
            if (oldEnabled === 'false') defaults.enabled = false;
            const oldCount = parseInt(win.localStorage.getItem(LEGACY_KEYS.count) || '0', 10);
            if (Number.isFinite(oldCount) && oldCount > 0) defaults.count = oldCount;
            const oldPos = win.localStorage.getItem(LEGACY_KEYS.pos);
            if (oldPos) {
                const p = JSON.parse(oldPos);
                if (p && typeof p.left === 'number' && typeof p.top === 'number') defaults.pos = p;
            }
            const oldRpc = win.localStorage.getItem(LEGACY_KEYS.rpcCfg);
            if (oldRpc) {
                const rc = JSON.parse(oldRpc);
                if (rc && typeof rc.autoStartDecision === 'string') defaults.decision = rc.autoStartDecision;
            }
            win.localStorage.setItem(STORAGE_KEY, JSON.stringify(defaults));
        } catch (e) {}
        return defaults;
    };

    const state = loadState();
    const clampInterval = (value, fallback, min, max) => {
        const n = Number(value);
        return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
    };
    state.rpcIntervalMs = clampInterval(state.rpcIntervalMs, 1200, 900, 30000);
    state.domIntervalMs = clampInterval(state.domIntervalMs, 1200, 800, 10000);
    let lastActionSummary = '待命中，自动监控审批';

    const saveState = () => {
        try {
            win.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
        } catch (e) {}
    };

    const isAllowedOrigin = (origin) => {
        if (!origin || origin === 'null') return false;
        if (origin === win.location.origin) return true;
        try {
            const h = new win.URL(origin).hostname.toLowerCase();
            return h === 'muse.ai' || h.endsWith('.muse.ai');
        } catch (e) {
            return false;
        }
    };

    // 本实例持有的全部句柄（退出时只清理自己，绝不误杀新实例）
    const owned = {
        rpcTimer: null,
        rpcWakeTimer: null,
        domTimer: null,
        domThrottleTimer: null,
        domDeferTimer: null,
        domVerifyTimers: new Set(),
        toastTimer: null,
        detailHideTimer: null,
        observers: new Set(),
        observedRoots: new Set(),
        destroyed: false,
    };

    const isActiveGen = () => !owned.destroyed && myGen === G.gen;

    // =========================================================================
    // 统一 UI：单胶囊（左键面板 / 按住拖拽 / 右键清零）+ 三标签面板 + 细滚动条
    // 说明：本模块只消费 state / G / credCfg，不直接操作审批或填密内部队列。
    // =========================================================================
    const UI_HOST_ID = 'muse-final-ui-v8';
    const UI_LEGACY_IDS = [
        'muse-aa-badge-v7', 'muse-aa-detail-v7', 'muse-aa-toast-v7',
        'muse-aa-pw-settings', 'muse-rpc-cred-ui-v24',
        'muse-merge-ui-v760', 'muse-merge-ui-v752', 'muse-merge-ui-v751', 'muse-merge-ui-v750',
        'muse-tm-badge-v63', 'muse-tm-badge-v6', '__muse_auto_approve_ball__'
    ];
    let ui = null;
    let panelOpen = false;
    let activeTab = 'app';
    let uiLogs = [];
    let legacyCleaned = false;
    let toastEl = null;
    let toastTimer = null;
    let toastLastKey = '';
    let toastLastAt = 0;
    let uiKeydownHandler = null;

    const clampUiPosition = (x, y, w, h) => {
        const vw = win.innerWidth || 1024;
        const vh = win.innerHeight || 768;
        return {
            x: Math.min(Math.max(6, x), Math.max(6, vw - (w || 120) - 6)),
            y: Math.min(Math.max(6, y), Math.max(6, vh - (h || 30) - 6)),
        };
    };

    function pushLog(level, msg, source) {
        const ts = new Date().toTimeString().slice(0, 8);
        const item = {
            ts,
            level: String(level || 'INFO'),
            src: String(source || '系统'),
            msg: String(msg == null ? '' : msg).slice(0, 600),
        };
        uiLogs.unshift(item);
        if (uiLogs.length > 200) uiLogs.length = 200;
        try {
            console.log(`[Muse融合] [${ts}] [${item.src}] [${item.level}] ${item.msg}`);
        } catch (e) {}
        renderLogs();
    }

    const cleanupLegacyBadgesOnce = () => {
        if (legacyCleaned || !isTop || !doc.body) return;
        legacyCleaned = true;
        for (const id of UI_LEGACY_IDS) {
            try {
                const old = doc.getElementById(id);
                if (old) old.remove();
            } catch (e) {}
        }
    };

    const formatClockTime = (ts) => {
        if (!ts || !Number.isFinite(ts)) return '';
        const d = new Date(ts);
        const pad = (n) => String(n).padStart(2, '0');
        return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    };

    function clearErrorToast(resetDedupe) {
        if (toastTimer) {
            clearTimeout(toastTimer);
            toastTimer = null;
        }
        if (ui && ui.toast) {
            ui.toast.classList.remove('show');
            ui.toast.textContent = '';
        }
        toastEl = null;
        if (resetDedupe) {
            toastLastKey = '';
            toastLastAt = 0;
        }
    }

    // 仅在异常时短暂提示；正常情况下完全安静。
    function showErrorToast(lineName, reason, durationMs = 4500) {
        if (!isTop || !isActiveGen()) return;
        if (!ui || !ui.toast) return;
        const text = `[${lineName}] ${String(reason || '执行出错')}`;
        const now = Date.now();
        if (text === toastLastKey && now - toastLastAt < 30000) return;
        toastLastKey = text;
        toastLastAt = now;
        clearErrorToast(false);

        toastEl = ui.toast;
        toastEl.textContent = text.length > 140 ? text.slice(0, 137) + '...' : text;
        toastEl.classList.add('show');

        const vw = win.innerWidth || 1024;
        const vh = win.innerHeight || 768;
        const r = ui.pill.getBoundingClientRect();
        const tw = Math.min(300, Math.max(180, toastEl.offsetWidth || 230));
        let left = r.left + r.width / 2 - tw / 2;
        left = Math.min(Math.max(8, left), Math.max(8, vw - tw - 8));
        let top = r.bottom + 8;
        if (top + 48 > vh - 8) top = Math.max(8, r.top - 52);
        toastEl.style.left = Math.round(left) + 'px';
        toastEl.style.top = Math.round(top) + 'px';

        toastTimer = setTimeout(() => {
            toastTimer = null;
            if (ui && ui.toast) ui.toast.classList.remove('show');
        }, durationMs);
    }

    const buildUnifiedUI = () => {
        if (ui || !doc.body) return;
        const stale = doc.getElementById(UI_HOST_ID);
        if (stale) stale.remove();

        const host = doc.createElement('div');
        host.id = UI_HOST_ID;
        host.setAttribute('data-muse-ui', '1');
        const shadow = host.attachShadow({ mode: 'open' });
        shadow.innerHTML = `
            <style>
                :host { all: initial; }
                * { box-sizing: border-box; }
                .pill {
                    position: fixed; z-index: 2147483647; display: inline-flex; align-items: center; gap: 6px;
                    height: 28px; padding: 0 10px; border-radius: 999px;
                    background: rgba(18, 20, 25, 0.88); backdrop-filter: blur(14px) saturate(140%);
                    border: 1px solid rgba(255, 255, 255, 0.14);
                    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.38), inset 0 1px 0 rgba(255, 255, 255, 0.06);
                    color: #eef1f6; font: 550 11.5px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
                    cursor: grab; user-select: none; touch-action: none; white-space: nowrap;
                }
                .pill.dragging { cursor: grabbing; }
                .dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: #6b7280; }
                .dot.ok { background: #10b981; box-shadow: 0 0 8px rgba(16, 185, 129, 0.7); }
                .dot.warn { background: #f59e0b; box-shadow: 0 0 8px rgba(245, 158, 11, 0.6); }
                .dot.off { background: #6b7280; }
                .chip {
                    display: inline-flex; align-items: center; gap: 3px; height: 18px; padding: 0 6px;
                    border-radius: 999px; background: rgba(255, 255, 255, 0.08);
                    color: #cbd5e1; font-size: 10.5px; font-weight: 600;
                }
                .chip b { color: #f8fafc; font-weight: 700; font-variant-numeric: tabular-nums; }
                .backdrop {
                    position: fixed; inset: 0; z-index: 2147483646; display: flex; align-items: center; justify-content: center;
                    padding: 16px; background: rgba(6, 8, 12, 0.5); backdrop-filter: blur(4px);
                    opacity: 0; pointer-events: none; transition: opacity 0.16s ease;
                }
                .backdrop.open { opacity: 1; pointer-events: auto; }
                .modal {
                    width: 100%; max-width: 364px; max-height: min(72vh, 560px); display: flex; flex-direction: column;
                    background: rgba(18, 20, 25, 0.96); backdrop-filter: blur(24px) saturate(160%);
                    border: 1px solid rgba(255, 255, 255, 0.11); border-radius: 16px;
                    box-shadow: 0 24px 64px rgba(0, 0, 0, 0.6), inset 0 1px 0 rgba(255, 255, 255, 0.06);
                    color: #f3f4f6; overflow: hidden;
                    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
                }
                .head { display: flex; align-items: center; justify-content: space-between; padding: 13px 15px 10px; }
                .brand { display: flex; align-items: center; gap: 9px; min-width: 0; }
                .brand .dot { width: 8px; height: 8px; }
                .title { font-size: 13px; font-weight: 650; color: #f8fafc; white-space: nowrap; }
                .version { font-size: 10.5px; color: #7c879b; margin-top: 2px; }
                .x { width: 26px; height: 26px; border: none; border-radius: 8px; background: transparent; color: #94a3b8; cursor: pointer; font-size: 13px; }
                .x:hover { background: rgba(255, 255, 255, 0.07); color: #f8fafc; }
                .tabs { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 4px; margin: 0 15px 10px; padding: 3px; border-radius: 11px; background: rgba(255, 255, 255, 0.05); }
                .tab { height: 28px; border: none; border-radius: 8px; background: transparent; color: #94a3b8; font-size: 11.5px; font-weight: 600; cursor: pointer; }
                .tab.active { background: rgba(255, 255, 255, 0.11); color: #f8fafc; }
                .tab .cnt { opacity: 0.7; font-weight: 500; }
                .body { padding: 0 15px 15px; overflow-y: auto; scrollbar-width: thin; scrollbar-color: rgba(255, 255, 255, 0.22) transparent; }
                .body::-webkit-scrollbar, .log-list::-webkit-scrollbar { width: 6px; height: 6px; }
                .body::-webkit-scrollbar-track, .log-list::-webkit-scrollbar-track { background: transparent; }
                .body::-webkit-scrollbar-thumb, .log-list::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, 0.2); border-radius: 999px; }
                .body::-webkit-scrollbar-thumb:hover, .log-list::-webkit-scrollbar-thumb:hover { background: rgba(255, 255, 255, 0.3); }
                .view { display: none; }
                .view.active { display: block; }
                .stats { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 10px; }
                .stat { padding: 9px 10px; border-radius: 11px; background: rgba(255, 255, 255, 0.035); border: 1px solid rgba(255, 255, 255, 0.06); min-width: 0; }
                .k { font-size: 10.5px; color: #94a3b8; margin-bottom: 3px; }
                .v { font-size: 12.5px; font-weight: 650; color: #f1f5f9; word-break: break-word; }
                .v.ok { color: #34d399; }
                .v.warn { color: #fbbf24; }
                .v.off { color: #94a3b8; }
                .card { padding: 9px 11px; border-radius: 11px; background: rgba(255, 255, 255, 0.03); border: 1px solid rgba(255, 255, 255, 0.06); margin-bottom: 10px; }
                .row { display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 11.5px; color: #cbd5e1; padding: 3px 0; }
                .row .muted { color: #94a3b8; text-align: right; word-break: break-word; }
                .desc { font-size: 10.5px; color: #7c879b; margin-top: 4px; line-height: 1.45; word-break: break-word; }
                .switch-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 0; border-bottom: 1px solid rgba(255, 255, 255, 0.05); }
                .switch-row:last-child { border-bottom: none; }
                .sw-title { font-size: 11.5px; font-weight: 550; color: #e2e8f0; }
                .sw-desc { font-size: 10.5px; color: #7c879b; margin-top: 1px; }
                .toggle { position: relative; width: 36px; height: 20px; flex: none; }
                .toggle input { opacity: 0; width: 0; height: 0; position: absolute; }
                .slider { position: absolute; inset: 0; border-radius: 999px; cursor: pointer; background: rgba(255, 255, 255, 0.14); transition: background 0.2s ease; }
                .slider::before { content: ""; position: absolute; left: 2px; top: 2px; width: 16px; height: 16px; border-radius: 50%; background: #fff; transition: transform 0.2s; }
                .toggle input:checked + .slider { background: #10b981; }
                .toggle input:checked + .slider::before { transform: translateX(16px); }
                .field { margin-bottom: 9px; }
                .field-label { display: flex; justify-content: space-between; font-size: 11px; font-weight: 550; color: #cbd5e1; margin-bottom: 4px; }
                .field-hint { font-size: 10.5px; color: #64748b; }
                .input-box { display: flex; align-items: center; background: rgba(11, 13, 18, 0.72); border: 1px solid rgba(255, 255, 255, 0.1); border-radius: 10px; }
                .input-box input { width: 100%; height: 33px; padding: 0 9px; border: none; outline: none; background: transparent; color: #f8fafc; font-size: 12.5px; }
                .select { width: 100%; height: 33px; padding: 0 8px; border-radius: 10px; border: 1px solid rgba(255, 255, 255, 0.1); background: rgba(11, 13, 18, 0.72); color: #f8fafc; font-size: 12px; outline: none; }
                .eye-btn { width: 32px; height: 32px; border: none; background: transparent; color: #64748b; cursor: pointer; }
                .btns { display: flex; gap: 6px; margin-top: 10px; }
                .btn { flex: 1; height: 33px; padding: 0 6px; border-radius: 10px; border: none; cursor: pointer; font-size: 11.5px; font-weight: 600; white-space: nowrap; }
                .btn-ghost { background: rgba(255, 255, 255, 0.07); color: #e2e8f0; border: 1px solid rgba(255, 255, 255, 0.08); }
                .btn-primary { background: #f8fafc; color: #0f172a; }
                .btn-primary.saved { background: #10b981; color: #042f2e; }
                .log-list { height: 268px; overflow-y: auto; padding: 7px; border-radius: 11px; background: rgba(10, 12, 16, 0.78); border: 1px solid rgba(255, 255, 255, 0.07); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10.5px; scrollbar-width: thin; scrollbar-color: rgba(255, 255, 255, 0.22) transparent; }
                .log-empty { height: 100%; display: flex; align-items: center; justify-content: center; color: #64748b; }
                .log-item { display: flex; align-items: flex-start; gap: 5px; padding: 4px 3px; border-bottom: 1px solid rgba(255, 255, 255, 0.04); line-height: 1.45; word-break: break-word; }
                .log-ts { color: #64748b; flex: none; }
                .tag { padding: 0 4px; border-radius: 4px; font-size: 9.5px; font-weight: 700; flex: none; }
                .tag-OK { background: rgba(16, 185, 129, 0.18); color: #34d399; }
                .tag-INFO { background: rgba(148, 163, 184, 0.16); color: #cbd5e1; }
                .tag-WARN { background: rgba(245, 158, 11, 0.18); color: #fbbf24; }
                .tag-ERR { background: rgba(239, 68, 68, 0.18); color: #f87171; }
                .tag-DOM { background: rgba(56, 189, 248, 0.18); color: #38bdf8; }
                .tag-DRY { background: rgba(168, 85, 247, 0.18); color: #c084fc; }
                .log-src { color: #64748b; flex: none; }
                .log-msg { color: #e2e8f0; }
                .toast {
                    position: fixed; z-index: 2147483647; max-width: 300px; padding: 6px 10px; border-radius: 10px;
                    background: rgba(127, 29, 29, 0.92); border: 1px solid rgba(252, 165, 165, 0.38);
                    color: #fef2f2; font: 500 11px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
                    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.35); backdrop-filter: blur(6px);
                    pointer-events: none; word-break: break-word; opacity: 0; transition: opacity 0.16s ease;
                }
                .toast.show { opacity: 1; }
            </style>

            <div class="pill" id="pill" title="左键打开面板 · 按住拖拽 · 右键清零">
                <span class="dot off" id="pillDot"></span>
                <span id="pillLabel">Muse</span>
                <span class="chip">审 <b id="pillApprove">0</b></span>
                <span class="chip">密 <b id="pillCred">0</b></span>
            </div>

            <div class="backdrop" id="backdrop">
                <div class="modal" role="dialog" aria-modal="true" aria-label="Muse 自动化面板">
                    <div class="head">
                        <div class="brand">
                            <span class="dot off" id="headDot"></span>
                            <div>
                                <div class="title">Muse 自动审批 + 自动填密码</div>
                                <div class="version" id="headVersion">v${VERSION}</div>
                            </div>
                        </div>
                        <button class="x" id="closeBtn" title="关闭 (Esc)">✕</button>
                    </div>
                    <div class="tabs">
                        <button class="tab active" data-tab="app">自动审批</button>
                        <button class="tab" data-tab="cred">自动填密码</button>
                        <button class="tab" data-tab="logs">日志 <span class="cnt" id="logCount">0</span></button>
                    </div>
                    <div class="body" id="modalBody">
                        <div class="view active" id="viewApp">
                            <div class="stats">
                                <div class="stat"><div class="k">审批协议</div><div class="v off" id="appRpcState">检测中</div></div>
                                <div class="stat"><div class="k">累计放行</div><div class="v" id="appCount">0</div></div>
                            </div>
                            <div class="switch-row"><div><div class="sw-title">启用自动审批</div><div class="sw-desc">关闭后只暂停审批，不影响填密</div></div><label class="toggle"><input type="checkbox" id="appEnabled" /><span class="slider"></span></label></div>
                            <div class="field"><div class="field-label"><span>审批档位</span><span class="field-hint">服务端不支持时自动降级</span></div>
                                <select id="appDecision" class="select">
                                    <option value="allow_always">永久允许</option>
                                    <option value="allow_once">允许一次</option>
                                    <option value="allow">允许</option>
                                </select>
                            </div>
                            <div class="card">
                                <div class="row"><span>最近动作</span><span class="muted" id="appLast">暂无</span></div>
                                <div class="row"><span>协议 / 兜底</span><span class="muted" id="appSplit">0 / 0</span></div>
                                <div class="desc" id="appReason">等待 HatchRpc 通道</div>
                            </div>
                            <div class="btns">
                                <button class="btn btn-primary" id="appScanBtn" type="button">立即查单/扫描</button>
                                <button class="btn btn-ghost" id="appClearBtn" type="button">清零审批计数</button>
                            </div>
                        </div>

                        <div class="view" id="viewCred">
                            <div class="stats">
                                <div class="stat"><div class="k">填密协议</div><div class="v off" id="credRpcState">检测中</div></div>
                                <div class="stat"><div class="k">本次静默入库</div><div class="v" id="credCount">0</div></div>
                            </div>
                            <div class="field">
                                <div class="field-label"><span>通用账号 / 邮箱</span><span class="field-hint">仅存本机</span></div>
                                <div class="input-box"><input type="text" id="credUser" autocomplete="off" placeholder="输入通用邮箱或账号" /></div>
                            </div>
                            <div class="field">
                                <div class="field-label"><span>通用密码</span><span class="field-hint">仅存油猴本地</span></div>
                                <div class="input-box">
                                    <input type="password" id="credPass" autocomplete="off" placeholder="输入通用密码" />
                                    <button class="eye-btn" id="credEye" type="button" title="显示/隐藏">👁</button>
                                </div>
                            </div>
                            <div class="switch-row"><div><div class="sw-title">启用自动填密码</div><div class="sw-desc">优先走 HatchRpc 静默直交</div></div><label class="toggle"><input type="checkbox" id="credEnabled" /><span class="slider"></span></label></div>
                            <div class="switch-row"><div><div class="sw-title">跨会话后台监控</div><div class="sw-desc">同步扫描主会话与近期旁聊</div></div><label class="toggle"><input type="checkbox" id="credCross" /><span class="slider"></span></label></div>
                            <div class="switch-row"><div><div class="sw-title">智能 DOM 兜底</div><div class="sw-desc">协议失败或手动点开时自动填并提交</div></div><label class="toggle"><input type="checkbox" id="credDom" /><span class="slider"></span></label></div>
                            <div class="switch-row"><div><div class="sw-title">隐身兜底（不闪弹窗）</div><div class="sw-desc">自动兜底时隐藏弹窗，超时显形</div></div><label class="toggle"><input type="checkbox" id="credStealth" /><span class="slider"></span></label></div>
                            <div class="btns">
                                <button class="btn btn-ghost" id="credScanBtn" type="button">立即扫描</button>
                                <button class="btn btn-primary" id="credSaveBtn" type="button">保存并扫描</button>
                            </div>
                        </div>

                        <div class="view" id="viewLogs">
                            <div class="log-list" id="logList"><div class="log-empty">暂无运行记录</div></div>
                            <div class="btns">
                                <button class="btn btn-ghost" id="selfTestBtn" type="button">协议自检</button>
                                <button class="btn btn-ghost" id="resetDoneBtn" type="button">重置已处理卡</button>
                                <button class="btn btn-ghost" id="copyLogBtn" type="button">复制日志</button>
                            </div>
                        </div>
                    </div>
                </div>
            </div>
            <div class="toast" id="toast"></div>
        `;

        doc.body.appendChild(host);
        const $ = (id) => shadow.getElementById(id);
        ui = {
            host, shadow,
            pill: $('pill'), pillDot: $('pillDot'), pillLabel: $('pillLabel'),
            pillApprove: $('pillApprove'), pillCred: $('pillCred'),
            backdrop: $('backdrop'), closeBtn: $('closeBtn'),
            headDot: $('headDot'), headVersion: $('headVersion'),
            tabs: Array.from(shadow.querySelectorAll('.tab')),
            views: { app: $('viewApp'), cred: $('viewCred'), logs: $('viewLogs') },
            appRpcState: $('appRpcState'), appCount: $('appCount'),
            appEnabled: $('appEnabled'), appDecision: $('appDecision'),
            appLast: $('appLast'), appSplit: $('appSplit'), appReason: $('appReason'),
            appScanBtn: $('appScanBtn'), appClearBtn: $('appClearBtn'),
            credRpcState: $('credRpcState'), credCount: $('credCount'),
            credUser: $('credUser'), credPass: $('credPass'), credEye: $('credEye'),
            credEnabled: $('credEnabled'), credCross: $('credCross'),
            credDom: $('credDom'), credStealth: $('credStealth'),
            credSaveBtn: $('credSaveBtn'), credScanBtn: $('credScanBtn'),
            logList: $('logList'), logCount: $('logCount'),
            selfTestBtn: $('selfTestBtn'), resetDoneBtn: $('resetDoneBtn'), copyLogBtn: $('copyLogBtn'),
            toast: $('toast'),
        };

        // 初始值只在挂载和保存时写入，render 时不覆盖用户正在输入的内容。
        ui.credUser.value = credCfg.username || '';
        ui.credPass.value = credCfg.password || '';
        ui.credEnabled.checked = credCfg.enabled !== false;
        ui.credCross.checked = credCfg.crossSession !== false;
        ui.credDom.checked = credCfg.domFallback !== false;
        ui.credStealth.checked = credCfg.stealthDom !== false;
        ui.appEnabled.checked = state.enabled !== false;
        ui.appDecision.value = ['allow_always', 'allow_once', 'allow'].includes(state.decision) ? state.decision : 'allow_always';

        // 胶囊位置：优先沿用审批 state.pos，其次沿用旧填密脚本的 GM 位置。
        let initPos = null;
        if (state.pos && typeof state.pos.left === 'number' && typeof state.pos.top === 'number') {
            initPos = { x: state.pos.left, y: state.pos.top };
        } else {
            try {
                const oldPos = (typeof GM_getValue === 'function') ? GM_getValue(CRED_POS_KEY, null) : null;
                if (oldPos && typeof oldPos.x === 'number' && typeof oldPos.y === 'number') {
                    initPos = { x: oldPos.x, y: oldPos.y };
                }
            } catch (e) {}
        }
        if (!initPos) initPos = { x: (win.innerWidth || 1024) - 150, y: 16 };
        const clamped = clampUiPosition(initPos.x, initPos.y, 140, 30);
        ui.pill.style.left = clamped.x + 'px';
        ui.pill.style.top = clamped.y + 'px';

        let drag = null;
        ui.pill.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;
            const rect = ui.pill.getBoundingClientRect();
            drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: rect.left, oy: rect.top, moved: false };
            try { ui.pill.setPointerCapture(e.pointerId); } catch (err) {}
        });
        ui.pill.addEventListener('pointermove', (e) => {
            if (!drag || e.pointerId !== drag.id) return;
            const dx = e.clientX - drag.sx;
            const dy = e.clientY - drag.sy;
            if (!drag.moved && Math.hypot(dx, dy) > 4) {
                drag.moved = true;
                ui.pill.classList.add('dragging');
            }
            if (!drag.moved) return;
            const p = clampUiPosition(drag.ox + dx, drag.oy + dy, ui.pill.offsetWidth || 140, ui.pill.offsetHeight || 30);
            ui.pill.style.left = p.x + 'px';
            ui.pill.style.top = p.y + 'px';
        });
        const endDrag = (e) => {
            if (!drag || e.pointerId !== drag.id) return;
            const moved = drag.moved;
            drag = null;
            ui.pill.classList.remove('dragging');
            try { ui.pill.releasePointerCapture(e.pointerId); } catch (err) {}
            if (moved) {
                const rect = ui.pill.getBoundingClientRect();
                state.pos = { left: Math.round(rect.left), top: Math.round(rect.top) };
                saveState();
                try { if (typeof GM_setValue === 'function') GM_setValue(CRED_POS_KEY, { x: state.pos.left, y: state.pos.top }); } catch (err) {}
            } else {
                setPanelOpen(!panelOpen);
            }
        };
        ui.pill.addEventListener('pointerup', endDrag);
        ui.pill.addEventListener('pointercancel', () => {
            drag = null;
            ui.pill.classList.remove('dragging');
        });
        ui.pill.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            resetCounts();
            pushLog('INFO', '计数已清零（已处理卡片记录保留）', '系统');
        });

        ui.closeBtn.addEventListener('click', () => setPanelOpen(false));
        ui.backdrop.addEventListener('click', (e) => { if (e.target === ui.backdrop) setPanelOpen(false); });
        ui.tabs.forEach((tab) => {
            tab.addEventListener('click', () => {
                activeTab = tab.getAttribute('data-tab') || 'app';
                renderTabs();
            });
        });

        ui.appEnabled.addEventListener('change', () => {
            setEnabled(!!ui.appEnabled.checked);
            pushLog('INFO', state.enabled ? '已启用自动审批' : '已暂停自动审批', '审批');
        });
        ui.appDecision.addEventListener('change', () => {
            const val = ui.appDecision.value;
            if (['allow_always', 'allow_once', 'allow'].includes(val)) {
                state.decision = val;
                saveState();
                pushLog('INFO', `审批档位已切换为 ${val}`, '审批');
            }
        });
        ui.appScanBtn.addEventListener('click', () => {
            pushLog('INFO', '已触发审批扫描', '审批');
            wakeRpcSoon();
            domScan();
        });
        ui.appClearBtn.addEventListener('click', () => {
            resetCounts();
            pushLog('INFO', '审批计数已清零', '审批');
        });

        ui.credEye.addEventListener('click', () => {
            ui.credPass.type = ui.credPass.type === 'password' ? 'text' : 'password';
        });
        ui.credSaveBtn.addEventListener('click', () => {
            credCfg.username = ui.credUser.value.trim();
            credCfg.password = ui.credPass.value;
            credCfg.enabled = !!ui.credEnabled.checked;
            credCfg.crossSession = !!ui.credCross.checked;
            credCfg.domFallback = !!ui.credDom.checked;
            credCfg.stealthDom = !!ui.credStealth.checked;
            credSaveCfg();
            addLog('INFO', `配置已保存 · 启用=${credCfg.enabled} · 跨会话=${credCfg.crossSession} · DOM兜底=${credCfg.domFallback}`);
            ui.credSaveBtn.classList.add('saved');
            ui.credSaveBtn.textContent = '✓ 已保存';
            setTimeout(() => {
                if (ui) {
                    ui.credSaveBtn.classList.remove('saved');
                    ui.credSaveBtn.textContent = '保存并扫描';
                }
            }, 1400);
            renderUI();
            scanAll('manual_save');
        });
        ui.credScanBtn.addEventListener('click', () => {
            pushLog('INFO', '已触发填密扫描', '填密');
            scanAll('manual_btn');
        });

        ui.selfTestBtn.addEventListener('click', () => { runSelfTest(); });
        ui.resetDoneBtn.addEventListener('click', () => { credResetDone(); });
        ui.copyLogBtn.addEventListener('click', async () => {
            const text = uiLogs.map((l) => `[${l.ts}] [${l.src}] [${l.level}] ${l.msg}`).join('\n') || '暂无日志';
            try {
                const clip = win.navigator && win.navigator.clipboard;
                if (clip && typeof clip.writeText === 'function') await clip.writeText(text);
                ui.copyLogBtn.textContent = '✓ 已复制';
                setTimeout(() => { if (ui) ui.copyLogBtn.textContent = '复制日志'; }, 1200);
            } catch (e) {}
        });

        uiKeydownHandler = (e) => {
            if (e.key === 'Escape' && panelOpen) setPanelOpen(false);
            if (e.altKey && !e.ctrlKey && !e.metaKey && String(e.key || '').toLowerCase() === 'p') {
                e.preventDefault();
                setPanelOpen(!panelOpen);
            }
        };
        win.addEventListener('keydown', uiKeydownHandler);

        renderTabs();
        renderUI();
    };

    function renderTabs() {
        if (!ui) return;
        ui.tabs.forEach((tab) => {
            tab.classList.toggle('active', (tab.getAttribute('data-tab') || '') === activeTab);
        });
        for (const key of Object.keys(ui.views)) {
            const view = ui.views[key];
            if (view) view.classList.toggle('active', key === activeTab);
        }
    }

    function renderLogs() {
        if (!ui || !ui.logList) return;
        if (ui.logCount) ui.logCount.textContent = String(uiLogs.length);
        ui.logList.textContent = '';
        if (!uiLogs.length) {
            const empty = doc.createElement('div');
            empty.className = 'log-empty';
            empty.textContent = '暂无运行记录';
            ui.logList.appendChild(empty);
            return;
        }
        const frag = doc.createDocumentFragment();
        for (const item of uiLogs) {
            const row = doc.createElement('div');
            row.className = 'log-item';
            const ts = doc.createElement('span');
            ts.className = 'log-ts';
            ts.textContent = item.ts;
            const tag = doc.createElement('span');
            tag.className = `tag tag-${item.level}`;
            tag.textContent = item.level;
            const src = doc.createElement('span');
            src.className = 'log-src';
            src.textContent = item.src;
            const msg = doc.createElement('span');
            msg.className = 'log-msg';
            msg.textContent = item.msg;
            row.append(ts, tag, src, msg);
            frag.appendChild(row);
        }
        ui.logList.appendChild(frag);
    }

    function mountUI() {
        if (!isTop || !doc.body) return;
        cleanupLegacyBadgesOnce();
        if (!ui) buildUnifiedUI();
        renderUI();
    }

    function unmountUI() {
        if (uiKeydownHandler) {
            try { win.removeEventListener('keydown', uiKeydownHandler); } catch (e) {}
            uiKeydownHandler = null;
        }
        if (ui && ui.host && ui.host.isConnected) ui.host.remove();
        ui = null;
        panelOpen = false;
        clearErrorToast(true);
    }

    function setPanelOpen(next) {
        mountUI();
        panelOpen = !!next;
        renderUI();
    }

    function resetCounts() {
        state.count = 0;
        state.rpcCount = 0;
        state.domCount = 0;
        state.lastRpcApprovedAt = 0;
        state.lastRpcApprovedLabel = '';
        lastActionSummary = '计数已清零';
        credHandledCount = 0;
        credSaveStats();
        credRecentSubmittedUrls.clear();
        saveState();
        renderUI();
    }

    function renderUI() {
        if (!ui) return;
        if (ui.backdrop) ui.backdrop.classList.toggle('open', panelOpen);

        const appOn = !!state.enabled;
        const credOn = !!credCfg.enabled && !!(credCfg.username && credCfg.password);
        const appRpcOk = !appOn || !!G.rpcReady;
        const credRpcOk = !credOn || !!credRpcReady;
        let dotCls = 'off';
        if (appOn || credOn) dotCls = (appRpcOk && credRpcOk) ? 'ok' : 'warn';

        ui.pillDot.className = `dot ${dotCls}`;
        if (ui.headDot) ui.headDot.className = `dot ${dotCls}`;
        ui.pillLabel.textContent = (appOn || credOn) ? 'Muse' : '暂停';
        ui.pillApprove.textContent = String(state.count || 0);
        ui.pillCred.textContent = String(credHandledCount || 0);
        ui.pill.classList.toggle('dragging', false);

        if (ui.appEnabled) ui.appEnabled.checked = appOn;
        if (ui.appDecision) {
            const want = ['allow_always', 'allow_once', 'allow'].includes(state.decision) ? state.decision : 'allow_always';
            if (doc.activeElement !== ui.appDecision || panelOpen === false) ui.appDecision.value = want;
        }

        // 审批状态
        const appStateText = !appOn
            ? '已暂停'
            : (G.rpcConnecting ? '连接中'
                : (G.rpcReady ? '已连接' : '未连接（兜底中）'));
        if (ui.appRpcState) {
            ui.appRpcState.textContent = appStateText;
            ui.appRpcState.className = `v ${!appOn ? 'off' : (G.rpcReady ? 'ok' : 'warn')}`;
        }
        if (ui.appCount) ui.appCount.textContent = String(state.count || 0);
        if (ui.appSplit) ui.appSplit.textContent = `${state.rpcCount || 0} / ${state.domCount || 0}`;
        if (ui.appLast) ui.appLast.textContent = lastActionSummary || '暂无';
        if (ui.appReason) {
            let reason = '等待 HatchRpc 通道';
            if (!appOn) reason = '自动审批已暂停（可在上方开关恢复）';
            else if (G.rpcReady) reason = '协议已连接，主动查询待批项';
            else if (G.rpcStatusReason) reason = G.rpcStatusReason;
            ui.appReason.textContent = reason;
        }

        // 填密状态
        let credStateText;
        if (!credCfg.enabled) credStateText = '已暂停';
        else if (!(credCfg.username && credCfg.password)) credStateText = '未配置账密';
        else if (credRpcReady) credStateText = '已连接';
        else credStateText = '未连接（DOM兜底）';
        if (ui.credRpcState) {
            ui.credRpcState.textContent = credStateText;
            ui.credRpcState.className = `v ${!credCfg.enabled ? 'off' : (credRpcReady ? 'ok' : 'warn')}`;
        }
        if (ui.credCount) ui.credCount.textContent = String(credHandledCount || 0);
        if (ui.logCount) ui.logCount.textContent = String(uiLogs.length);

        renderLogs();
    }

    // 兼容旧审批代码的调用名
    function renderBadge() {
        renderUI();
    }

    const recordApproved = (source, detailText) => {
        if (!isActiveGen()) return;
        const summary = `${source === 'rpc' ? '协议' : '点控'} · ${detailText || '已放行'}`;
        if (isTop) {
            state.count++;
            if (source === 'rpc') {
                state.rpcCount++;
                state.lastRpcApprovedAt = Date.now();
                state.lastRpcApprovedLabel = detailText || '已放行';
            } else {
                state.domCount++;
            }
            lastActionSummary = summary;
            saveState();
            renderUI();
        } else {
            try {
                win.top.postMessage({
                    type: 'MUSE_AA_APPROVED',
                    source,
                    detail: detailText || '',
                }, '*');
            } catch (e) {}
        }
    };

    const broadcastEnabledToFrames = (enabled) => {
        if (!isTop) return;
        try {
            const iframes = doc.querySelectorAll('iframe');
            for (const frame of iframes) {
                try {
                    if (frame.contentWindow) {
                        frame.contentWindow.postMessage({ type: 'MUSE_AA_SYNC', enabled }, '*');
                    }
                } catch (e) {}
            }
        } catch (e) {}
    };

    const onWindowMessage = (e) => {
        if (!isActiveGen() || !e || !e.data || typeof e.data !== 'object') return;
        if (!isAllowedOrigin(e.origin)) return;
        if (e.data.type === 'MUSE_AA_APPROVED' && isTop) {
            recordApproved(e.data.source === 'rpc' ? 'rpc' : 'dom', e.data.detail);
        } else if (e.data.type === 'MUSE_AA_SYNC' && !isTop && typeof e.data.enabled === 'boolean') {
            state.enabled = e.data.enabled;
            syncRuntimeEnabled();
        }
    };

    const onStorageSync = (e) => {
        if (!isActiveGen() || !e || e.key !== STORAGE_KEY || !e.newValue) return;
        try {
            const next = JSON.parse(e.newValue);
            if (next && typeof next.enabled === 'boolean') {
                state.enabled = next.enabled;
                syncRuntimeEnabled();
                if (isTop) {
                    if (typeof next.count === 'number') state.count = next.count;
                    if (typeof next.rpcCount === 'number') state.rpcCount = next.rpcCount;
                    if (typeof next.domCount === 'number') state.domCount = next.domCount;
                    if (typeof next.lastRpcApprovedAt === 'number') state.lastRpcApprovedAt = next.lastRpcApprovedAt;
                    if (typeof next.lastRpcApprovedLabel === 'string') state.lastRpcApprovedLabel = next.lastRpcApprovedLabel;
                    renderUI();
                }
            }
        } catch (err) {}
    };

    const onResize = () => {
        if (!ui || !ui.pill || !ui.pill.isConnected) return;
        const rect = ui.pill.getBoundingClientRect();
        const p = clampUiPosition(rect.left, rect.top, ui.pill.offsetWidth || 140, ui.pill.offsetHeight || 30);
        ui.pill.style.left = p.x + 'px';
        ui.pill.style.top = p.y + 'px';
    };

    // =========================================================================
    // 引擎 A（第一引擎）：协议优先主动轮询引擎（React 18/19 双缓冲提取 + 失败显式归因退避）
    // =========================================================================

    function fiberOf(el) {
        if (!el) return null;
        try {
            for (const k of Object.keys(el)) {
                if (k.startsWith('__reactContainer') || k.startsWith('__reactFiber')) {
                    return el[k];
                }
            }
        } catch (e) {}
        return null;
    }

    function findRootFibers() {
        const roots = [];
        const seen = new Set();
        const pushFromFiber = (f) => {
            if (!f || typeof f !== 'object') return;
            let r = f;
            let steps = 0;
            while (r && r.return && steps++ < 500) r = r.return;
            // React 18 HostRoot.stateNode.current 始终指向最新已提交树，优先扫描防拿到过期双缓冲快照
            if (r && r.stateNode && r.stateNode.current && typeof r.stateNode.current === 'object') {
                const cur = r.stateNode.current;
                if (!seen.has(cur)) {
                    seen.add(cur);
                    roots.push(cur);
                }
            }
            if (r && !seen.has(r)) {
                seen.add(r);
                roots.push(r);
            }
            if (r && r.alternate && typeof r.alternate === 'object' && !seen.has(r.alternate)) {
                seen.add(r.alternate);
                roots.push(r.alternate);
            }
        };

        const sels = ['#__next', '#root', '#app', '[data-reactroot]', 'main', 'body', 'html'];
        for (const sel of sels) {
            const el = doc.querySelector(sel);
            const f = fiberOf(el);
            if (f) pushFromFiber(f);
        }
        if (roots.length) return roots;

        const all = doc.querySelectorAll('*');
        const limit = Math.min(all.length, 2500);
        for (let i = 0; i < limit; i++) {
            const f = fiberOf(all[i]);
            if (f) {
                pushFromFiber(f);
                if (roots.length) return roots;
            }
        }
        return roots;
    }

    function collectFiberContexts() {
        const collectFrom = (startFibers, out, seenVals) => {
            if (!startFibers.length) return;
            const seen = new Set();
            const stack = [...startFibers].reverse();
            let guard = 0;
            const pushValue = (v, source) => {
                if (!v || (typeof v !== 'object' && typeof v !== 'function')) return;
                if (seenVals.has(v)) return;
                seenVals.add(v);
                out.push({ value: v, source });
            };
            while (stack.length && guard++ < 200000) {
                const f = stack.pop();
                if (!f || typeof f !== 'object' || seen.has(f)) continue;
                seen.add(f);

                // 路径 1：Consumer dependencies.firstContext 链（避开已重置的 context._currentValue）
                const deps = f.dependencies;
                if (deps && deps.firstContext) {
                    let c = deps.firstContext;
                    let n = 0;
                    while (c && n++ < 200) {
                        if (c.memoizedValue !== undefined) pushValue(c.memoizedValue, 'consumer');
                        c = c.next;
                    }
                }

                // 路径 2：Provider memoizedProps.value（React 18 Provider / React 19 Context 组件）
                const fType = f.type;
                if (fType && typeof fType === 'object' && ('_context' in fType || '_currentValue' in fType)) {
                    if (f.memoizedProps && 'value' in f.memoizedProps && f.memoizedProps.value !== undefined) {
                        pushValue(f.memoizedProps.value, 'provider');
                    }
                }

                // 路径 3：直接挂在任意 fiber.memoizedProps.value 上的 HatchRpc（v2.4.0 实测路径）
                if (f.memoizedProps && f.memoizedProps.value !== undefined) {
                    pushValue(f.memoizedProps.value, 'fiber-value');
                }

                if (f.return) stack.push(f.return);
                if (f.child) stack.push(f.child);
                if (f.sibling) stack.push(f.sibling);
            }
        };

        const out = [];
        const seenVals = new Set();
        const roots = findRootFibers();
        collectFrom(roots, out, seenVals);
        if (out.some((c) => c.value && typeof c.value.sendRequest === 'function')) return out;

        // React 根树未命中候选时，再按旧版 v2.4.0 的方式从 DOM 元素的 React 属性补充扫描。
        const extra = [];
        try {
            const all = doc.querySelectorAll('body *');
            const limit = Math.min(all.length, 3000);
            for (let i = 0; i < limit; i++) {
                const f = fiberOf(all[i]);
                if (f) extra.push(f);
            }
        } catch (e) {}
        collectFrom(extra, out, seenVals);
        return out;
    }

    function isRpcCtx(v) {
        // 放宽判定：真实页面上的 HatchRpc 只保证有 sendRequest；不再因缺少 gatewayUrl 等成对字段而漏检。
        if (!v || (typeof v !== 'object' && typeof v !== 'function')) return false;
        return typeof v.sendRequest === 'function';
    }

    function isUsableRpcCtx(v) {
        if (!isRpcCtx(v)) return false;
        const st = String(v.connectionState || '').toLowerCase();
        if (st === 'disconnected' || st === 'closed' || st === 'error') return false;
        if ('isReady' in v) return v.isReady === true;
        if (st) return st === 'connected';
        return true;
    }

    function invalidateRpcCtx({ preserveReady = false } = {}) {
        G.ctx = null;
        G.scanRes = null;
        G.scanAt = 0;
        if (!preserveReady && G.rpcReady) {
            G.rpcReady = false;
            renderBadge();
        }
    }

    // 严格区分“已就绪 context”与“尚未就绪的候选 context”，根治假就绪 Bug
    function findRpcCtx({ allowPending = false } = {}) {
        if (G.ctx) {
            if (isUsableRpcCtx(G.ctx)) return G.ctx;
            G.ctx = null;
        }

        const now = Date.now();
        if (now - G.scanAt < 800) {
            if (isUsableRpcCtx(G.scanRes)) {
                G.ctx = G.scanRes;
                return G.scanRes;
            }
            return allowPending && isRpcCtx(G.scanRes) ? G.scanRes : null;
        }

        const candidates = collectFiberContexts().filter((c) => isRpcCtx(c.value));
        G.rpcCandidates = candidates.map((c) => c.value);
        G.scanAt = now;
        if (!candidates.length) {
            G.scanRes = null;
            return null;
        }

        const readyHit = candidates.find((c) => isUsableRpcCtx(c.value));
        if (readyHit) {
            G.ctx = readyHit.value;
            G.scanRes = readyHit.value;
            return readyHit.value;
        }

        const pendingHit =
            candidates.find((c) => c.value.connectionState === 'connected') ||
            candidates.find((c) => c.value.gatewayUrl) ||
            candidates[0];
        G.scanRes = pendingHit.value;
        return allowPending ? pendingHit.value : null;
    }

    function getTargetOpts(ctx) {
        const key = ctx && ctx.connectionAuthority && ctx.connectionAuthority.targetKey;
        return key ? { expectedTargetKey: key } : {};
    }

    function withTimeout(promise, timeoutMs, label) {
        let timer = null;
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => {
                const err = new Error(`${label} 超时（${timeoutMs}ms）`);
                err.code = 'RPC_TIMEOUT';
                reject(err);
            }, timeoutMs);
        });
        return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
            if (timer) clearTimeout(timer);
        });
    }

    function toPageRealm(obj) {
        if (obj === undefined) return undefined;
        if (obj === null || typeof obj !== 'object') return obj;
        try {
            return win.JSON.parse(win.JSON.stringify(obj));
        } catch (e) {
            return obj;
        }
    }

    async function rpcCall(method, payload, opts) {
        let ctx = findRpcCtx({ allowPending: true });
        if (!ctx) {
            throw new Error('未找到 HatchRpc context（页面可能尚未连接 VM）');
        }
        if (!isUsableRpcCtx(ctx)) {
            if (typeof ctx.ensureLiveConnection === 'function') {
                try {
                    await withTimeout(Promise.resolve().then(() => ctx.ensureLiveConnection()), 6000, 'ensureLiveConnection');
                    const refreshed = findRpcCtx({ allowPending: true });
                    if (refreshed) ctx = refreshed;
                } catch (wakeErr) {
                    // 握手失败交给上层退避；这里不再重复抛出新异常
                }
            }
        }
        if (!isUsableRpcCtx(ctx)) {
            throw new Error('HatchRpc is not ready');
        }

        const targets = [ctx];
        try {
            for (const c of G.rpcCandidates || []) {
                if (c && c !== ctx && typeof c.sendRequest === 'function') targets.push(c);
            }
        } catch (e) {}

        const timeoutMs = method === 'egress.approval.decide' ? 12000 : 8000;
        let lastErr = null;
        for (const target of targets) {
            if (target !== ctx && !isUsableRpcCtx(target)) continue;
            const params = toPageRealm(payload === undefined || payload === null ? {} : payload);
            const finalOpts = toPageRealm({ ...getTargetOpts(target), ...(opts || {}) });
            try {
                // 显式保留 target 作为 this，避免解构/代理导致 e[i] is not a function
                return await withTimeout(
                    Promise.resolve().then(() => target.sendRequest.call(target, String(method), params, finalOpts)),
                    timeoutMs,
                    method
                );
            } catch (e) {
                lastErr = e;
                const msg = String((e && e.message) || e);
                if (!/is not a function/i.test(msg)) throw e;
            }
        }
        throw lastErr || new Error('HatchRpc sendRequest unavailable');
    }

    function isConnectionError(err) {
        const msg = (err && err.message) ? err.message : String(err || '');
        return /not ready|not connected|disconnected|socket|closed|timeout|target|network|reconnect|未找到/i.test(msg);
    }

    function isAuthError(err) {
        const msg = (err && err.message) ? err.message : String(err || '');
        return /\b(401|403)\b|unauthorized|unauthenticated|forbidden|permission denied|not authorized|no permission|access denied|auth/i.test(msg);
    }

    function isDecisionRejectedError(err) {
        const msg = (err && err.message) ? err.message : String(err || '');
        if (isConnectionError(err)) return false;
        return /decision|allow_always|not allowed|unsupported|invalid|forbidden|cannot|only|400|bad request|disallowed|policy/i.test(msg);
    }

    function isDecisionUnsupportedError(err) {
        if (!err || isConnectionError(err) || isAuthError(err)) return false;
        const msg = (err.message || String(err)).toLowerCase();
        return /not an available decision|decision\s+[^.!?]{0,100}\s+not available|unsupported decision|decision (is )?not supported|invalid decision|allow_always (is )?not supported|allow_always not allowed|永久允许.*不支持|不支持.*永久允许|不支持.*decision|不支持.*档位/i.test(msg);
    }

    function isRpcResultRejected(res) {
        if (!res || typeof res !== 'object') return false;
        if (res.ok === false || res.success === false || res.accepted === false) return true;
        if (typeof res.error === 'string' && res.error) return true;
        if (res.error && typeof res.error === 'object' && res.error.message) return true;
        return false;
    }

    function pendingOf(r) {
        if (Array.isArray(r)) return r;
        if (!r || typeof r !== 'object') return [];
        const inner = (r.data && typeof r.data === 'object')
            ? r.data
            : ((r.result && typeof r.result === 'object') ? r.result : r);
        if (Array.isArray(inner)) return inner;
        const c = inner.pending_approvals
            ?? inner.pendingApprovals
            ?? (inner.approvals && inner.approvals.pending)
            ?? (Array.isArray(inner.approvals) ? inner.approvals : null)
            ?? inner.pending
            ?? inner.items
            ?? [];
        return Array.isArray(c) ? c : [];
    }

    const idOf = (a) => (a && (a.approval_id ?? a.approvalId ?? a.id)) || null;
    const titleOf = (a) => (a && (a.title ?? a.request_name ?? a.summary ?? a.method ?? a.connector)) || '';

    // 档位选择链：严格优先永久/全部允许，服务端不允许时自动降级到单次允许
    function buildDecisionChain(approval, preferred = 'allow_always') {
        const priority = ['allow_always', 'allow_once', 'allow'];
        const pref = priority.includes(preferred) ? preferred : 'allow_always';
        const fallbackOrder = priority.slice(priority.indexOf(pref));

        const rawOpts = approval && (
            approval.allowed_decisions ||
            approval.allowedDecisions ||
            approval.decision_options ||
            approval.decisions ||
            approval.mode_options
        );

        if (Array.isArray(rawOpts) && rawOpts.length) {
            const norm = rawOpts
                .map((x) => (typeof x === 'string' ? x : (x && (x.kind || x.value || x.decision || x.id))))
                .filter((x) => typeof x === 'string');
            if (norm.length) {
                const aliases = { always_allow: 'allow_always', allow_all: 'allow_always', approve: 'allow' };
                const supported = new Set(norm.map((x) => aliases[x] || x));
                const maxIndex = priority.indexOf(pref);
                const matched = priority.slice(Math.max(0, maxIndex)).filter((p) => supported.has(p));
                return matched;
            }
        }
        return [...new Set(fallbackOrder)];
    }

    async function decideRaw(approvalId, decision = 'allow_always', opts = {}) {
        if (!approvalId) throw new Error('缺少 approvalId');
        const payload = { approval_id: approvalId, decision };
        if (opts.alwaysScope) {
            payload.always_scope = opts.alwaysScope;
            if (decision === 'allow_always') payload.allow_always_scope = opts.alwaysScope;
        }
        if (opts.reason) payload.reason = opts.reason;
        const res = await rpcCall('egress.approval.decide', payload);
        if (isRpcResultRejected(res)) {
            const errMsg = (res.error && res.error.message) || res.error || res.message || `decision ${decision} rejected`;
            throw new Error(String(errMsg));
        }
        return res;
    }

    async function decideSmart(approval, preferred = state.decision, opts = {}) {
        const approvalId = typeof approval === 'string' ? approval : idOf(approval);
        const chain = buildDecisionChain(typeof approval === 'string' ? null : approval, preferred);
        if (!approvalId) throw new Error('缺少 approvalId');
        if (!chain.length) throw new Error('服务端未提供可用的审批档位，未发送审批请求');

        let lastErr = null;
        for (let i = 0; i < chain.length; i++) {
            const decision = chain[i];
            try {
                const res = await decideRaw(approvalId, decision, opts);
                return { ok: true, decision, res };
            } catch (e) {
                lastErr = e;
                // 传输失败/超时可能是“服务端已处理但响应丢失”：不盲目重放，交给下一轮查询协调。
                if (isConnectionError(e)) {
                    invalidateRpcCtx();
                    throw e;
                }
                // 只在服务端明确表示当前档位不支持时，才尝试更窄权限档位。
                const hasNext = i + 1 < chain.length;
                if (hasNext && isDecisionUnsupportedError(e)) {
                    continue;
                }
                throw e;
            }
        }
        throw lastErr || new Error('审批应答失败');
    }

    // v7.2.0 漏批原因记录（同文本同原因 5 秒内只记一次，防刷屏）
    function noteDomSkip(text, reason) {
        if (!Array.isArray(G.domSkipLog)) G.domSkipLog = [];
        const now = Date.now();
        const last = G.domSkipLog[G.domSkipLog.length - 1];
        if (last && last.text === text && last.reason === reason && now - last.at < 5000) return;
        G.domSkipLog.push({ text: String(text || '').slice(0, 40), reason, at: now });
        if (G.domSkipLog.length > 30) G.domSkipLog.shift();
    }

    // v7.2.0 对账确认：某条已从待批名单消失 = 服务端确实处理了，这时才计数
    function confirmVerified(id, entry) {
        G.pendingVerify.delete(id);
        G.failState.delete(id);
        G.seen.set(id, Date.now());
        G.lastRpcApproveAt = Date.now();
        const tierLabel = entry.decision === 'allow_always'
            ? '永久允许'
            : (entry.decision === 'allow_once' ? '允许一次' : entry.decision);
        G.rpcLog.push({ id, title: entry.title, decision: entry.decision, ok: true, verified: true, at: Date.now() });
        if (G.rpcLog.length > 200) G.rpcLog.shift();
        recordApproved('rpc', `${tierLabel}${entry.title ? ' · ' + entry.title : ''}`);
        pushLog('OK', `审批已确认：${tierLabel}${entry.title ? ' · ' + entry.title : ''}`, '审批');
        console.log(TAG, `✓ [对账确认 ${tierLabel}]`, id, entry.title);
    }

    // v7.2.0 对账：名单里消失=已批成；超时仍在名单上=没批成，解除占位交退避重试
    function reconcileVerify(activeIds) {
        if (!G.pendingVerify || G.pendingVerify.size === 0) return;
        const now = Date.now();
        for (const [id, entry] of [...G.pendingVerify]) {
            if (!activeIds.has(id)) { confirmVerified(id, entry); continue; }
            const deadline = entry.uncertain ? 10000 : 20000;
            if (now - entry.at > deadline) {
                G.pendingVerify.delete(id);
                G.seen.delete(id);
                const prev = G.failState.get(id) || { count: 0, nextTryAt: 0 };
                G.failState.set(id, { count: prev.count, nextTryAt: Math.max(prev.nextTryAt, now + 2000) });
                G.rpcLog.push({ id, title: entry.title, ok: false, error: '对账未通过：批单后仍在待批名单', at: now });
                if (G.rpcLog.length > 200) G.rpcLog.shift();
                console.warn(TAG, '⚠ [对账未通过，稍后重试]', id, entry.title);
                pushLog('WARN', `对账未通过，稍后重试：${entry.title || id}`, '审批');
            }
        }
    }

    let rpcTickRunning = false;
    let rpcIdlePollCount = 0;
    let rpcConsecutiveFails = 0;
    let rpcLastLogKey = '';
    let rpcLastLogAt = 0;
    let rpcSameErrCount = 0;
    let lastEnsureConnAt = 0;

    function nextRpcBackoffMs(failCount) {
        // 协议失败退避：1.5s -> 3s -> 6s -> 12s -> 24s -> 上限 30s，自动重试不刷屏
        const exp = Math.min(Math.max(0, failCount - 1), 5);
        return Math.min(1500 * Math.pow(2, exp), 30000);
    }

    function reportRpcFailure(category, rawError, nextRetryMs) {
        const raw = (rawError && rawError.message) ? rawError.message : String(rawError || category);
        const now = Date.now();
        const logKey = `${category}|${raw}`;
        if (logKey === rpcLastLogKey) {
            rpcSameErrCount++;
        } else {
            rpcLastLogKey = logKey;
            rpcSameErrCount = 1;
        }

        const reason = raw && raw !== category ? `${category}：${raw}` : category;
        G.rpcStatusReason = reason;
        G.rpcLastError = {
            category,
            reason,
            raw,
            at: now,
            count: rpcSameErrCount,
            nextRetryMs,
        };

        G.rpcLog.push({ type: 'rpc-error', category, error: raw, count: rpcSameErrCount, nextRetryMs, at: now });
        if (G.rpcLog.length > 200) G.rpcLog.shift();

        // 首次出现、原因变化、或间隔足够长时打印，绝不静默装死，也不刷屏
        const shouldLog = rpcSameErrCount === 1 || rpcSameErrCount === 3 || (now - rpcLastLogAt >= 30000);
        if (shouldLog) {
            rpcLastLogAt = now;
            const retrySec = Math.max(1, Math.round(nextRetryMs / 1000));
            console.warn(
                TAG,
                `⚠ [协议线异常 #${rpcSameErrCount}] ${reason}（${retrySec}s 后自动重试，期间 DOM 第二引擎兜底）`
            );
            showErrorToast('协议线', reason);
            pushLog('WARN', `协议线异常：${reason}（${retrySec}s 后重试）`, '审批');
        }
        renderBadge();
    }

    function markRpcHealthy() {
        const wasOffline = !G.rpcReady || rpcConsecutiveFails > 0;
        rpcConsecutiveFails = 0;
        G.rpcConnecting = false;
        G.rpcConnectingSince = 0;
        G.rpcReconnectAttempts = 0;
        G.rpcMissingSince = 0;
        rpcLastLogKey = '';
        rpcSameErrCount = 0;
        G.rpcLastError = null;
        G.rpcStatusReason = '已连接';
        clearErrorToast(true);
        if (!G.rpcReady) {
            G.rpcReady = true;
            renderBadge();
        }
        if (wasOffline) {
            console.log(TAG, '✓ [协议线已连接] 第一引擎主动轮询 egress.approvals 中');
            pushLog('OK', '协议线已连接，开始主动查单', '审批');
        }
    }

    function pruneRpcMaps(activeIds) {
        const now = Date.now();
        for (const [id, ts] of G.seen.entries()) {
            if (!activeIds.has(id) && now - ts > 600000) G.seen.delete(id);
        }
        for (const id of G.failState.keys()) {
            if (!activeIds.has(id)) G.failState.delete(id);
        }
    }

    async function rpcTick() {
        if (!isTop || !isActiveGen() || rpcTickRunning) return;
        rpcTickRunning = true;
        let nextDelay = state.rpcIntervalMs || 1200;

        try {
            if (!state.enabled) {
                nextDelay = 1500;
                return;
            }

            // 第一步：获取真正就绪的协议通道（无 DOM 卡也独立持续查询）
            let readyCtx = findRpcCtx({ allowPending: false });
            if (readyCtx) {
                G.rpcConnecting = false;
                G.rpcConnectingSince = 0;
                G.rpcReconnectAttempts = 0;
                G.rpcMissingSince = 0;
            }
            if (!readyCtx) {
                const pendingCtx = findRpcCtx({ allowPending: true });
                const now = Date.now();
                if (!pendingCtx) {
                    if (!G.rpcMissingSince) G.rpcMissingSince = now;
                    const missingFor = now - G.rpcMissingSince;
                    if (missingFor < 5000) {
                        // React/工作区短暂卸载或尚未挂载时，先重扫，不立即误切到页面点击。
                        G.rpcConnecting = true;
                        G.rpcStatusReason = `等待 HatchRpc 上下文挂载（${Math.ceil((5000 - missingFor) / 1000)} 秒宽限）`;
                        nextDelay = 1000;
                        renderBadge();
                        return;
                    }
                } else {
                    G.rpcMissingSince = 0;
                }
                const connectionState = String((pendingCtx && pendingCtx.connectionState) || '').toLowerCase();
                const isConnecting = connectionState === 'connecting' || connectionState === 'reconnecting';

                // isReady=false 且 connectionState=connecting 是握手过程，不是断线；先等 15 秒，再有限次数主动拉活。
                if (isConnecting) {
                    if (!G.rpcConnectingSince) {
                        G.rpcConnectingSince = now;
                        G.rpcReconnectAttempts = 0;
                    }
                    const waited = now - G.rpcConnectingSince;
                    if (waited < 15000) {
                        G.rpcConnecting = true;
                        G.rpcStatusReason = '协议通道连接中，等待握手完成';
                        nextDelay = 1000;
                        renderBadge();
                        return;
                    }

                    if (pendingCtx && typeof pendingCtx.ensureLiveConnection === 'function' &&
                        G.rpcReconnectAttempts < 2 && now - lastEnsureConnAt >= 5000) {
                        G.rpcReconnectAttempts++;
                        lastEnsureConnAt = now;
                        G.rpcConnecting = true;
                        G.rpcStatusReason = `协议握手超时，尝试恢复 ${G.rpcReconnectAttempts}/2`;
                        nextDelay = 1000;
                        renderBadge();
                        let wakeTimer = null;
                        try {
                            await Promise.race([
                                Promise.resolve().then(() => pendingCtx.ensureLiveConnection()),
                                new Promise((_, reject) => {
                                    wakeTimer = setTimeout(() => {
                                        const err = new Error('ensureLiveConnection 等待超时');
                                        err.code = 'RPC_TIMEOUT';
                                        reject(err);
                                    }, 4000);
                                }),
                            ]);
                        } catch (wakeErr) {
                            console.warn(TAG, `协议恢复尝试 ${G.rpcReconnectAttempts}/2 未完成：`, wakeErr);
                            if (wakeErr && wakeErr.code === 'RPC_TIMEOUT') nextDelay = Math.max(nextDelay, 15000);
                        } finally {
                            if (wakeTimer) clearTimeout(wakeTimer);
                        }
                        if (!isActiveGen() || !state.enabled) return;
                        invalidateRpcCtx({ preserveReady: true });
                        G.rpcConnectingSince = Date.now();
                        return;
                    }

                    G.rpcConnecting = false;
                    G.rpcReady = false;
                    rpcConsecutiveFails = Math.max(rpcConsecutiveFails, 2);
                    G.rpcStatusReason = '协议通道连接超时';
                    renderBadge();
                } else {
                    G.rpcConnecting = false;
                    G.rpcConnectingSince = 0;
                    G.rpcReconnectAttempts = 0;
                }

                // 若通道处于断开/休眠状态，按退避节奏主动调用 ensureLiveConnection() 拉活，但绝不对 connecting 状态盲发请求
                if (pendingCtx && typeof pendingCtx.ensureLiveConnection === 'function') {
                    const st = pendingCtx.connectionState;
                    const shouldWake = (st === 'disconnected' || st === 'closed' || st === 'error') && (now - lastEnsureConnAt >= 5000);
                    if (shouldWake) {
                        lastEnsureConnAt = now;
                        try {
                            await withTimeout(
                                Promise.resolve().then(() => pendingCtx.ensureLiveConnection()),
                                6000,
                                'ensureLiveConnection'
                            );
                            if (!isActiveGen() || !state.enabled) return;
                            invalidateRpcCtx();
                            readyCtx = findRpcCtx({ allowPending: false });
                        } catch (wakeErr) {
                            if (!isActiveGen() || !state.enabled) return;
                            rpcConsecutiveFails++;
                            if (rpcConsecutiveFails >= 2) G.rpcReady = false;
                            nextDelay = nextRpcBackoffMs(rpcConsecutiveFails);
                            if (wakeErr && wakeErr.code === 'RPC_TIMEOUT') nextDelay = Math.max(nextDelay, 15000);
                            reportRpcFailure('连不上', wakeErr, nextDelay);
                            return;
                        }
                    }
                }

                if (!readyCtx) {
                    rpcConsecutiveFails++;
                    if (rpcConsecutiveFails >= 2) G.rpcReady = false;
                    nextDelay = nextRpcBackoffMs(rpcConsecutiveFails);
                    if (!pendingCtx) {
                        reportRpcFailure('连不上', '未找到 HatchRpc 通道（页面未进入工作区或 React 尚未挂载）', nextDelay);
                    } else {
                        const detail = `通道未就绪（isReady=${String(pendingCtx.isReady)}, connectionState=${String(pendingCtx.connectionState || 'unknown')}）`;
                        reportRpcFailure('连不上', detail, nextDelay);
                    }
                    return;
                }
            }

            // 第二步：主动向审批系统查询待批单子（完全不依赖页面出卡或 DOM 扫描）
            const resp = await rpcCall('egress.approvals', {});
            if (!isActiveGen()) return;
            if (!state.enabled) return;
            if (isRpcResultRejected(resp)) {
                const errMsg = (resp.error && resp.error.message) || resp.error || resp.message || 'egress.approvals 返回失败';
                throw new Error(String(errMsg));
            }

            markRpcHealthy();

            const list = pendingOf(resp);
            const activeIds = new Set();
            const now = Date.now();
            let loopCompleted = true;

            // v7.2.0 在飞清道夫：占坑超过 30 秒没释放视为卡死，强制回收，避免一条堵死整条线
            for (const [fid, fat] of [...G.inFlight]) {
                if (now - fat > 30000) {
                    G.inFlight.delete(fid);
                    console.warn(TAG, '⚠ [在飞超时自清]', fid);
                }
            }

            for (const item of list) {
                if (!isActiveGen() || !state.enabled) break;
                const id = idOf(item);
                if (!id) continue;
                activeIds.add(id);

                if (G.seen.has(id) || G.inFlight.has(id)) continue;

                const fs = G.failState.get(id);
                if (fs && now < fs.nextTryAt) continue;

                // 请求发出前立刻占坑，彻底杜绝并发重复批
                G.inFlight.set(id, Date.now());
                const title = titleOf(item);
                try {
                    const out = await decideSmart(item, state.decision);
                    G.seen.set(id, Date.now());
                    G.failState.delete(id);
                    if (!isActiveGen() || !state.enabled) continue;
                    // v7.2.0：批完不立刻计数，先入对账队列；下一轮名单里消失才算真批成（confirmVerified）
                    G.pendingVerify.set(id, { at: Date.now(), title, decision: out.decision, uncertain: false });
                    console.log(TAG, '✓ [协议已批，待对账]', id, title, out.decision);
                } catch (err) {
                    const prev = G.failState.get(id) || { count: 0, nextTryAt: 0 };
                    const count = prev.count + 1;
                    // 单项失败指数退避（2s -> 4s -> 8s -> 16s -> 30s -> 45s），永不永久拉黑
                    const exponentialBackoff = Math.min(2000 * Math.pow(2, Math.min(count - 1, 4)), 45000);
                    const backoff = err && err.code === 'RPC_TIMEOUT' ? Math.max(15000, exponentialBackoff) : exponentialBackoff;
                    G.failState.set(id, { count, nextTryAt: Date.now() + backoff });
                    if (err && err.code === 'RPC_TIMEOUT') {
                        G.rpcUncertainUntil = Math.max(G.rpcUncertainUntil || 0, Date.now() + 20000);
                    }
                    // v7.2.0：连接失败/超时属于「结果不确定」——也许服务端已批；入对账队列，下一轮看名单定性
                    if (isConnectionError(err) || (err && err.code === 'RPC_TIMEOUT')) {
                        if (!G.pendingVerify.has(id)) {
                            G.pendingVerify.set(id, { at: Date.now(), title, decision: state.decision, uncertain: true });
                        }
                    }
                    if (!isActiveGen() || !state.enabled) continue;
                    const msg = (err && err.message) ? err.message : String(err);
                    G.rpcLog.push({ id, title, ok: false, error: msg, count, at: Date.now() });
                    if (G.rpcLog.length > 200) G.rpcLog.shift();
                    if (count <= 2 || count % 5 === 0) {
                        const cat = isAuthError(err) ? '没权限' : (isConnectionError(err) ? '连不上' : '接口报错');
                        console.warn(TAG, `✗ [协议批单失败:${cat} #${count}，${Math.round(backoff / 1000)}s后再试]`, id, msg);
                    }
                    if (isConnectionError(err)) {
                        rpcConsecutiveFails++;
                        invalidateRpcCtx({ preserveReady: rpcConsecutiveFails < 2 });
                        nextDelay = nextRpcBackoffMs(rpcConsecutiveFails);
                        if (err && err.code === 'RPC_TIMEOUT') nextDelay = Math.max(nextDelay, 15000);
                        reportRpcFailure('连不上', err, nextDelay);
                        loopCompleted = false;
                        break;
                    }
                } finally {
                    G.inFlight.delete(id);
                }
            }

            if (loopCompleted) reconcileVerify(activeIds);

            // 空闲时逐步降低主动查单频率：约 1.2s -> 2.4s -> 4.8s -> 最多 6s；
            // 有待批或待对账项目时立即恢复配置的基础频率。
            const basePollMs = state.rpcIntervalMs || 1200;
            if (loopCompleted && list.length === 0 && G.pendingVerify.size === 0) {
                rpcIdlePollCount = Math.min(rpcIdlePollCount + 1, 4);
                nextDelay = Math.min(basePollMs * Math.pow(2, rpcIdlePollCount), 6000);
            } else {
                rpcIdlePollCount = 0;
                nextDelay = basePollMs;
            }

            pruneRpcMaps(activeIds);
        } catch (e) {
            if (!isActiveGen() || !state.enabled) return;
            rpcIdlePollCount = 0;
            rpcConsecutiveFails++;
            nextDelay = nextRpcBackoffMs(rpcConsecutiveFails);
            if (e && e.code === 'RPC_TIMEOUT') nextDelay = Math.max(nextDelay, 15000);
            const category = isAuthError(e) ? '没权限' : (isConnectionError(e) ? '连不上' : '接口报错');
            if (isConnectionError(e)) {
                invalidateRpcCtx({ preserveReady: rpcConsecutiveFails < 2 });
            } else if (findRpcCtx({ allowPending: false })) {
                // 服务端/权限类响应不是传输断线；保持协议引擎在线，避免误触发页面点击兜底。
                // 注意：这里不能调 markRpcHealthy()，它会清掉失败计数与报错去重，
                // 导致退避永远停在第一档、同一报错的提示和日志每 1.5s 反复刷屏（v7.0.4 已修，勿回退）。
                G.rpcReady = true;
            }
            reportRpcFailure(category, e, nextDelay);
        } finally {
            rpcTickRunning = false;
            if (isActiveGen() && state.enabled) {
                owned.rpcTimer = setTimeout(rpcTick, nextDelay);
            } else {
                owned.rpcTimer = null;
            }
        }
    }

    let lastRpcWakeAt = 0;
    function wakeRpcSoon() {
        if (!isTop || !isActiveGen() || !state.enabled || !G.rpcReady) return;
        const now = Date.now();
        if (rpcTickRunning || now - lastRpcWakeAt < 350) return;
        lastRpcWakeAt = now;
        if (owned.rpcWakeTimer) clearTimeout(owned.rpcWakeTimer);
        owned.rpcWakeTimer = setTimeout(() => {
            owned.rpcWakeTimer = null;
            if (!isActiveGen() || !state.enabled || rpcTickRunning) return;
            if (owned.rpcTimer) {
                clearTimeout(owned.rpcTimer);
                owned.rpcTimer = null;
            }
            rpcTick();
        }, 90);
    }

    // =========================================================================
    // 引擎 B：DOM 穿透精准点击引擎（五级档位 + 上下文防误点 + 验成败计数）
    // =========================================================================

    const NEGATIVE_RE = /拒绝|不允许|不同意|不分享|取消|暂不|停止|删除|移除|撤回|关闭|退出|\b(deny|reject|disallow|cancel|decline|block|revoke|delete|remove|dismiss|close)\b/i;

    const REJECT_PAIR_RE = /拒绝|不允许|不同意|不分享|全部拒绝|暂不|取消|\b(deny|reject|decline|cancel|disallow|deny all|reject all|do not allow|don't allow)\b/i;

    const APPROVAL_CLUES = [
        '需要批准', '需要审批', '需要审核', '需要确认', '需要你的确认',
        '请求权限', '权限请求', '待审批', '审批请求', '操作确认',
        '允许 muse', '允许muse', '允许此操作', '允许该操作',
        '上传这个文件', '上传文件', '创建公开链接', '公开链接', '授予权限',
        '把信息分享给', '分享信息', '共享页面', 'share information with', 'share information', 'share this page',
        'approval required', 'permission required', 'pending approval',
        'needs approval', 'requires approval', 'requesting permission',
        'allow muse', 'approve action', 'approve this', 'grant permission',
        'wants to', 'upload this file', 'public link', 'confirm action',
    ];

    // 五级档位词典（严格优先：全部/永久 > 永久/始终 > 批量单次 > 范围/任务内 > 单个允许）
    const TIER1_EXACT = new Set([
        '全部永久允许', '全部始终允许', '始终全部允许', '永久全部允许',
        '全部允许', '允许全部', '全部批准', '批准全部', '一律允许', '全部同意',
        'always allow all', 'allow all always', 'allow all', 'approve all', 'permit all',
    ]);
    const TIER2_EXACT = new Set([
        '永久允许', '始终允许', '总是允许', '一直允许', '永久批准', '始终批准', '一律放行',
        '总是允许此站点', '始终允许此站点', '总是允许此网站', '始终允许此网站',
        '总是允许此连接器', '始终允许此连接器', '总是允许此域名', '始终允许此域名',
        'allow always', 'always allow', 'always allow this site', 'always allow this website',
        'always allow this domain', 'always allow this connector',
        'approve always', 'always approve', 'permit always', 'trust always',
    ]);
    const TIER3_EXACT = new Set([
        '全部允许一次', '全部批准一次', '本次全部允许', '允许全部一次',
        'allow all once', 'approve all once',
    ]);
    const TIER4_EXACT = new Set([
        '此网站内允许', '此任务内允许',
        'allow for this site', 'allow for this task',
    ]);
    const TIER5_EXACT = new Set([
        '允许', '允许一次', '本次允许', '仅允许本次', '仅此一次', '批准', '批准一次', '确认允许', '同意',
        'allow', 'allow once', 'approve', 'approve once', 'permit',
        '共享页面', 'share page',
    ]);

    const INTERACTIVE_SELECTOR = 'button, [role="button"], a[role="button"], input[type="button"], input[type="submit"]';
    const FORBIDDEN_ANCESTOR_SELECTOR = 'pre, code, nav, header, footer, [role="navigation"], [role="banner"], [role="contentinfo"], [role="toolbar"], [role="menubar"], [role="menu"], [role="listbox"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [data-radix-menu-content], [data-radix-menu-sub-content], [data-radix-dropdown-menu-content], [data-radix-dropdown-menu-sub-content], [data-radix-context-menu-content], [data-radix-context-menu-sub-content], [data-radix-collection-item], [data-slot="dropdown-menu-content"], [data-slot="dropdown-menu-sub-content"], [data-slot="context-menu-content"], [data-slot="context-menu-sub-content"], [inert], [data-muse-aa-ui="1"]';

    const domCooldownMap = new WeakMap();
    const domPendingVerify = new Set();
    const domFirstSeenMap = new WeakMap();
    const domFailCountMap = new WeakMap();
    const domFailureSuppressed = new WeakSet();
    const domSuppressedUntil = new WeakMap();
    let lastDomClickAt = 0;
    let lastContextMenuAt = 0;
    const onContextMenuGuard = () => { lastContextMenuAt = Date.now(); };
    function isOpenMenuPresent() {
        const sel = '[role="menu"], [role="listbox"], [data-radix-menu-content], [data-radix-context-menu-content], [data-slot="dropdown-menu-content"], [data-slot="context-menu-content"]';
        for (const root of collectCandidateRoots()) {
            if (!root || !root.querySelectorAll) continue;
            try {
                for (const el of root.querySelectorAll(sel)) {
                    const rect = el.getBoundingClientRect && el.getBoundingClientRect();
                    if (rect && rect.width > 1 && rect.height > 1) return true;
                }
            } catch (e) {}
        }
        return false;
    }

    function getParentAcrossShadow(node) {
        if (!node) return null;
        if (node.parentElement) return node.parentElement;
        try {
            const root = node.getRootNode && node.getRootNode();
            if (root && root.host) return root.host;
        } catch (e) {}
        return null;
    }

    function hasForbiddenAncestor(el) {
        let cur = el;
        let steps = 0;
        while (cur && steps++ < 15) {
            if (cur.id === UI_HOST_ID || (cur.getAttribute && cur.getAttribute('data-muse-ui') === '1')) return true;
            try {
                if (cur.matches && cur.matches(FORBIDDEN_ANCESTOR_SELECTOR)) return true;
            } catch (e) {}
            cur = getParentAcrossShadow(cur);
        }
        return false;
    }

    function extractVisibleText(el) {
        if (!el) return '';
        if (el.tagName === 'INPUT') {
            return String(el.value || el.getAttribute('aria-label') || '');
        }
        let buf = '';
        const walk = (node) => {
            if (!node) return;
            if (node.nodeType === 3) {
                buf += node.nodeValue || '';
                return;
            }
            if (node.nodeType !== 1) return;
            const tag = node.tagName;
            if (tag === 'SVG' || tag === 'STYLE' || tag === 'SCRIPT' || tag === 'NOSCRIPT') return;
            if (node.getAttribute && node.getAttribute('aria-hidden') === 'true') return;
            const children = node.childNodes;
            if (children) {
                for (let i = 0; i < children.length; i++) walk(children[i]);
            }
        };
        walk(el);
        const trimmed = buf.replace(/\s+/g, ' ').trim();
        if (trimmed) return trimmed;
        return String(el.getAttribute && el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim();
    }

    function normalizeButtonText(raw) {
        if (!raw) return '';
        let t = String(raw).replace(/\s+/g, ' ').trim();
        // 去掉末尾常见角标、数字计数与快捷键提示：如 "全部允许 (3)"、"Allow always ↵"、"全部允许 · 2"
        t = t
            .replace(/\s*[\(（\[]\s*\d+\s*[\)）\]]\s*$/u, '')
            .replace(/\s*[·•\-|]\s*\d+\s*$/u, '')
            .replace(/\s*(↵|⏎|⌘↵|ctrl\+enter|enter)\s*$/iu, '')
            .replace(/\s+\d+\s*$/u, '')
            .replace(/^[\s✓✔✅⚡•·]+|[\s✓✔✅⚡•·]+$/gu, '')
            .trim();
        return t.toLowerCase();
    }

    function classifyButtonTier(rawText) {
        if (!rawText || rawText.length > 44) return 0;
        if (NEGATIVE_RE.test(rawText)) return 0;
        const norm = normalizeButtonText(rawText);
        if (!norm || norm.length > 34) return 0;
        if (NEGATIVE_RE.test(norm)) return 0;
        if (TIER1_EXACT.has(norm)) return 1;
        if (TIER2_EXACT.has(norm)) return 2;
        if (TIER3_EXACT.has(norm)) return 3;
        if (TIER4_EXACT.has(norm)) return 4;
        if (TIER5_EXACT.has(norm)) return 5;
        return 0;
    }

    function isDisabledButton(el) {
        if (!el) return true;
        if (el.disabled === true) return true;
        if (el.getAttribute && (el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('disabled'))) return true;
        return false;
    }

    function isVisibleButton(el) {
        if (!el || !el.isConnected) return false;
        try {
            const rect = el.getBoundingClientRect();
            if (rect.width < 15 || rect.height < 12 || rect.width > 360 || rect.height > 110) return false;
            const style = win.getComputedStyle(el);
            if (!style) return true;
            if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') return false;
            if (parseFloat(style.opacity) < 0.1) return false;
            return true;
        } catch (e) {
            return false;
        }
    }

    function hasReactOnClick(el) {
        if (!el) return false;
        try {
            for (const k of Object.keys(el)) {
                if ((k.startsWith('__reactProps$') || k.startsWith('__reactEventHandlers$')) &&
                    el[k] && typeof el[k].onClick === 'function') {
                    return true;
                }
            }
        } catch (e) {}
        return false;
    }

    function extractTextExcluding(root, excluded) {
        if (!root) return '';
        let buf = '';
        const walk = (node) => {
            if (!node || node === excluded) return;
            if (node.nodeType === 3) {
                buf += node.nodeValue || '';
                return;
            }
            if (node.nodeType !== 1) return;
            const tag = node.tagName;
            if (tag === 'SVG' || tag === 'STYLE' || tag === 'SCRIPT' || tag === 'NOSCRIPT') return;
            if (node.getAttribute && node.getAttribute('aria-hidden') === 'true') return;
            const children = node.childNodes;
            if (children) {
                for (let i = 0; i < children.length; i++) walk(children[i]);
            }
        };
        walk(root);
        return buf.replace(/\s+/g, ' ').trim();
    }

    // 审批上下文校验：普通“允许/Allow/Approve”文案单独出现时不构成审批证据。
    function verifyApprovalContext(btn) {
        if (hasForbiddenAncestor(btn)) return { ok: false };

        const role = ((btn.getAttribute && btn.getAttribute('role')) || '').toLowerCase();
        if (role === 'switch' || role === 'checkbox' || role === 'radio' || role === 'tab' ||
            role === 'menuitemcheckbox' || role === 'menuitemradio') {
            return { ok: false };
        }

        const ownNorm = normalizeButtonText(extractVisibleText(btn));
        const shareTarget = ownNorm === '共享页面' || ownNorm === 'share page';

        let cur = getParentAcrossShadow(btn);
        for (let depth = 0; depth < 7 && cur; depth++) {
            const tag = (cur.tagName || '').toUpperCase();
            if (tag === 'BODY' || tag === 'HTML') break;

            // 判据 1：同一卡片/弹窗内存在配对的“拒绝/取消”类按钮（最铁审批特征）
            if (cur.querySelectorAll) {
                const peerTextSize = (cur.textContent || '').trim().length;
                const peers = peerTextSize <= 900 ? cur.querySelectorAll(INTERACTIVE_SELECTOR) : [];
                for (let i = 0; i < peers.length && i < 12; i++) {
                    const peer = peers[i];
                    if (peer === btn || !peer.isConnected) continue;
                    const pText = extractVisibleText(peer);
                    if (pText && pText.length <= 28) {
                        if (shareTarget) {
                            if (/不分享|不要分享|do not share|don't share/i.test(pText)) {
                                return { ok: true, clue: `配对按钮:${pText}` };
                            }
                        } else if (REJECT_PAIR_RE.test(pText)) {
                            return { ok: true, clue: `配对按钮:${pText}` };
                        }
                    }
                }
            }

            // 判据 2：祖先容器包含明确的审批/权限提示语（且容器文字量合理，非整页正文）
            // 审批线索必须来自按钮之外；避免按钮自己写着“共享页面”，自证为审批卡。
            const cText = extractTextExcluding(cur, btn);
            if (cText.length > 0 && cText.length <= 1200) {
                const lower = cText.toLowerCase();
                for (let i = 0; i < APPROVAL_CLUES.length; i++) {
                    const clue = APPROVAL_CLUES[i];
                    if (shareTarget && (clue === '共享页面' || clue === 'share this page')) continue;
                    if (lower.includes(clue)) {
                        return { ok: true, clue: `卡片文案:${clue}` };
                    }
                }
            }

            // 如果已经爬到一个明确的弹窗/对话框外层还没命中，也继续检查上一层直到上限
            cur = getParentAcrossShadow(cur);
        }

        return { ok: false };
    }

    function getActiveShadowRoots() {
        const roots = [];
        for (const ref of G.shadowRefs) {
            const sr = (ref && typeof ref.deref === 'function') ? ref.deref() : ref;
            if (!sr || (sr.host && !sr.host.isConnected)) {
                G.shadowRefs.delete(ref);
                continue;
            }
            roots.push(sr);
        }
        return roots;
    }

    function collectCandidateRoots() {
        const roots = [];
        const visited = new Set();

        const addRoot = (r) => {
            if (!r || visited.has(r)) return;
            visited.add(r);
            roots.push(r);
        };

        // iframe 由其自身匹配到的 userscript 实例处理，避免顶层与子 frame 双重点击。
        addRoot(doc);
        const shadows = getActiveShadowRoots();
        for (let i = 0; i < shadows.length; i++) {
            addRoot(shadows[i]);
        }
        return roots;
    }

    function findBestApprovalButton(now) {
        const roots = collectCandidateRoots();
        const checkedNodes = new Set();
        let best = null; // { target, rawText, tier, clue }

        const considerNode = (el, isStandardInteractive) => {
            if (!el || checkedNodes.has(el)) return;
            checkedNodes.add(el);

            const target = (el.closest && el.closest(INTERACTIVE_SELECTOR)) || el;
            if (target !== el && checkedNodes.has(target)) return;
            checkedNodes.add(target);

            const priorFails = domFailCountMap.get(target) || 0;
            if (isTop && G.rpcReady && priorFails >= 2) {
                let until = domSuppressedUntil.get(target);
                if (!until) {
                    until = now + 60000;
                    domSuppressedUntil.set(target, until);
                }
                if (now < until) {
                    noteDomSkip(extractVisibleText(target), '协议在线且页面点击连续无效，抑制中');
                    if (!domFailureSuppressed.has(target)) {
                    domFailureSuppressed.add(target);
                    console.warn(TAG, `⚠ 协议在线时页面按钮「${extractVisibleText(target)}」已连续无效 ${priorFails} 次，暂停重复点击；协议离线时会恢复兜底`);
                    }
                    return;
                }
                domFailureSuppressed.delete(target);
                domSuppressedUntil.delete(target);
                domFailCountMap.set(target, 0);
            }

            if (isDisabledButton(target) || domPendingVerify.has(target)) return;
            const lastClick = domCooldownMap.get(target) || 0;
            const retryDelay = priorFails > 0 ? Math.min(2000 * Math.pow(2, Math.min(priorFails - 1, 4)), 30000) : 1500;
            if (now - lastClick < retryDelay) { noteDomSkip(extractVisibleText(target), '重试冷却中'); return; }

            const rawText = extractVisibleText(target);
            const tier = classifyButtonTier(rawText);
            if (!tier) return;

            // 已有同级或更高档位候选时跳过，省去几何与上下文检查开销
            if (best && tier >= best.tier) return;

            if (!isVisibleButton(target)) return;

            // 非标准按钮（如自定义 div/span）要求具备明确点击特征
            if (!isStandardInteractive) {
                let clickable = hasReactOnClick(target);
                if (!clickable) {
                    try {
                        const style = win.getComputedStyle(target);
                        clickable = !!(style && style.cursor === 'pointer');
                    } catch (e) {}
                }
                if (!clickable) return;
            }

            const ctx = verifyApprovalContext(target);
            if (!ctx.ok) { noteDomSkip(rawText, '无审批上下文'); return; }

            best = { target, rawText, tier, clue: ctx.clue };
        };

        // 第一梯队：标准交互按钮（极快）
        for (let r = 0; r < roots.length; r++) {
            const root = roots[r];
            if (!root.querySelectorAll) continue;
            const btns = root.querySelectorAll(INTERACTIVE_SELECTOR);
            for (let i = 0; i < btns.length; i++) {
                considerNode(btns[i], true);
            }
        }

        // 第二梯队：若未找到标准按钮，补充检查对话框/审批卡片中的自定义可点击元素（兼容非 button 实现）
        if (!best) {
            const containerSel = '[role="dialog"], [role="alertdialog"], [data-state="open"], [data-radix-popper-content-wrapper], [class*="approval" i], [class*="permission" i], [class*="modal" i], [class*="confirm" i]';
            for (let r = 0; r < roots.length; r++) {
                const root = roots[r];
                if (!root.querySelectorAll) continue;
                const dialogs = root.querySelectorAll(containerSel);
                for (let d = 0; d < dialogs.length; d++) {
                    const nodes = dialogs[d].querySelectorAll('div, span, a');
                    const limit = Math.min(nodes.length, 300);
                    for (let i = 0; i < limit; i++) {
                        const n = nodes[i];
                        if (n.childElementCount > 3) continue;
                        considerNode(n, false);
                    }
                }
            }
        }

        return best;
    }

    function dispatchClickChain(el) {
        if (!el) return;
        try {
            // 直接触发元素 click，不模拟鼠标移动、按下或抬起事件。
            if (typeof el.click === 'function') {
                el.click();
            } else {
                el.dispatchEvent(new win.Event('click', { bubbles: true, cancelable: true }));
            }
        } catch (e) {}
    }

    // 延迟验证点击是否真正生效：只有按钮消失/禁用/文案变化才计入真实通过
    function verifyDomClickOutcome(btn, rawText, tier, clue) {
        domPendingVerify.add(btn);
        const checkpoints = [220, 520, 950];
        let idx = 0;
        const scheduleCheck = (fn, delay) => {
            const timer = setTimeout(() => {
                owned.domVerifyTimers.delete(timer);
                fn();
            }, delay);
            owned.domVerifyTimers.add(timer);
        };

        const check = () => {
            if (!isActiveGen() || !state.enabled) {
                domPendingVerify.delete(btn);
                return;
            }
            const gone = !btn.isConnected;
            const disabled = !gone && isDisabledButton(btn);
            const hidden = !gone && !isVisibleButton(btn);
            const textChanged = !gone && !disabled && !hidden && (classifyButtonTier(extractVisibleText(btn)) === 0);

            if (gone || disabled || hidden || textChanged) {
                domPendingVerify.delete(btn);
                domFailCountMap.delete(btn);
                domFailureSuppressed.delete(btn);
                domSuppressedUntil.delete(btn);
                G.domLog.push({ text: rawText, tier, clue, ok: true, at: Date.now() });
                if (G.domLog.length > 200) G.domLog.shift();
                recordApproved('dom', rawText);
                console.log(TAG, `✓ [页面精点 T${tier}] 已生效「${rawText}」(${clue})`);
                pushLog('DOM', `页面审批点击已生效：「${rawText}」`, '审批');
                return;
            }

            idx++;
            if (idx < checkpoints.length) {
                const delta = checkpoints[idx] - checkpoints[idx - 1];
                scheduleCheck(check, delta);
            } else {
                // 超过 950ms 仍纹丝不动：不虚增计数，记录一次失败以便下轮升级破冰模式
                domPendingVerify.delete(btn);
                const fails = (domFailCountMap.get(btn) || 0) + 1;
                domFailCountMap.set(btn, fails);
                G.domLog.push({ text: rawText, tier, clue, ok: false, fails, at: Date.now() });
                if (G.domLog.length > 200) G.domLog.shift();
                console.warn(TAG, `⚠ [页面精点未生效#${fails}]「${rawText}」，不计入通过数，按冷却策略重试`);
                showErrorToast('兜底线', `点击「${rawText}」未生效，稍后自动重试`);
                pushLog('WARN', `页面审批点击未生效：「${rawText}」`, '审批');
            }
        };

        scheduleCheck(check, checkpoints[0]);
    }


    // =========================================================================
    // 引擎 C：HatchRpc 静默填密（协议优先 + 跨会话 + 隐身 DOM 兜底）
    // 存储键沿用 v2.4.0：muse_rpc_cred_cfg_v2 / muse_rpc_cred_done_v22 / muse_rpc_cred_pos_v2
    // =========================================================================
    const CRED_CFG_KEY = 'muse_rpc_cred_cfg_v2';
    const CRED_DONE_KEY = 'muse_rpc_cred_done_v22';
    const CRED_POS_KEY = 'muse_rpc_cred_pos_v2';
    const CRED_STATS_KEY = 'muse_rpc_cred_stats_v1';
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const WIDGET_TAG_RE = /\[\[hatch_widget:([A-Za-z0-9._:-]+)\]\]/g;
    const DONE_CARD_RE = /已保存|已登录|登录信息已保存|saved|signed\s*in/i;
    const NEG_BTN_RE = /取消|关闭|返回|跳过|删除|显示|隐藏|查看|复制|生成|1password|google|apple|passkey|cancel|close|back|skip|delete|show|hide|copy|generate/i;
    const STRONG_SUBMIT_RE = /^(输入|下一步|继续|保存|确定|确认|提交|完成|创建|保存密码|保存凭据|创建密码|登录|next|continue|save|confirm|submit|done|create|save password|sign in|log in)$/i;
    const LOOSE_SUBMIT_RE = /输入|下一步|继续|保存|确定|确认|提交|完成|创建|next|continue|save|confirm|submit/i;
    const CRED_BOOT_TIME = Date.now();

    const CRED_DEFAULT_CFG = {
        enabled: true,
        crossSession: true,
        domFallback: true,
        stealthDom: true,
        dryRun: false,
        showPill: true,
        username: '',
        password: '',
        pollMs: 2200,
        maxExtraSessions: 20,
    };

    function credLoadCfg() {
        try {
            const saved = credStoreGet(CRED_CFG_KEY, {});
            return { ...CRED_DEFAULT_CFG, ...(saved && typeof saved === 'object' ? saved : {}) };
        } catch (e) {
            return { ...CRED_DEFAULT_CFG };
        }
    }

    function credSaveCfg() {
        try {
            credStoreSet(CRED_CFG_KEY, credCfg);
        } catch (e) {}
    }

    // GM 存储优先；在 F12 控制台直接注入（没有 GM_*）的环境下降级到本页 localStorage。
    function credStoreGet(key, fallback) {
        try {
            if (typeof GM_getValue === 'function') return GM_getValue(key, fallback);
        } catch (e) {}
        try {
            const raw = win.localStorage.getItem('__muse_cred__' + key);
            return raw == null ? fallback : JSON.parse(raw);
        } catch (e) {
            return fallback;
        }
    }

    function credStoreSet(key, value) {
        let saved = false;
        try {
            if (typeof GM_setValue === 'function') {
                GM_setValue(key, value);
                saved = true;
            }
        } catch (e) {}
        if (!saved) {
            try { win.localStorage.setItem('__muse_cred__' + key, JSON.stringify(value)); } catch (e) {}
        }
    }

    function credLoadStats() {
        try {
            const saved = credStoreGet(CRED_STATS_KEY, {});
            return { handledCount: Math.max(0, Number(saved && saved.handledCount) || 0) };
        } catch (e) {
            return { handledCount: 0 };
        }
    }

    function credSaveStats() {
        try { credStoreSet(CRED_STATS_KEY, { handledCount: Math.max(0, Number(credHandledCount) || 0) }); } catch (e) {}
    }

    let credCfg = credLoadCfg();

    // 一次性迁移：v7.4.0 曾把通用账密存在 localStorage 的 autoFill* 字段里。
    // 迁移到油猴隔离存储后立即从 localStorage 清除，避免明文长期留在页面存储。
    if ((!credCfg.username || !credCfg.password) && (state.autoFillAccount || state.autoFillPassword)) {
        credCfg.username = credCfg.username || state.autoFillAccount || '';
        credCfg.password = credCfg.password || state.autoFillPassword || '';
        credSaveCfg();
        state.autoFillAccount = '';
        state.autoFillPassword = '';
        saveState();
    }

    function credLoadDoneMap() {
        try {
            const m = credStoreGet(CRED_DONE_KEY, {});
            return m && typeof m === 'object' ? m : {};
        } catch (e) {
            return {};
        }
    }

    function credMarkDone(key, meta) {
        const map = credLoadDoneMap();
        map[key] = { at: Date.now(), ...(meta || {}) };
        const keys = Object.keys(map);
        if (keys.length > 600) {
            keys
                .sort((a, b) => ((map[a] && map[a].at) || 0) - ((map[b] && map[b].at) || 0))
                .slice(0, keys.length - 600)
                .forEach((k) => delete map[k]);
        }
        try {
            credStoreSet(CRED_DONE_KEY, map);
        } catch (e) {}
    }

    function credResetDone() {
        try {
            credStoreSet(CRED_DONE_KEY, {});
        } catch (e) {}
        credFailMap.clear();
        credRecentSubmittedUrls.clear();
        credLoggedOnceKeys.clear();
        addLog('INFO', '已重置已处理卡片记录');
    }

    function credIsCardDone(doneMap, card) {
        if (doneMap[card.key]) return true;
        for (const k of Object.keys(doneMap)) {
            const meta = doneMap[k];
            if (meta && meta.pageUrl === card.pageUrl) return true;
            if (typeof k === 'string' && k.endsWith('::' + card.pageUrl)) return true;
        }
        return false;
    }

    function shortHash(str) {
        let h = 2166136261;
        const s = String(str || '');
        for (let i = 0; i < s.length; i++) {
            h ^= s.charCodeAt(i);
            h = Math.imul(h, 16777619);
        }
        return (h >>> 0).toString(36);
    }

    function makeCardKey(pageUrl, captureAuth, sessionId, widgetId) {
        if (captureAuth) return `auth::${shortHash(captureAuth)}::${pageUrl}`;
        return `card::${sessionId || 'main'}::${widgetId || 'dom'}::${pageUrl}`;
    }

    function makeUuid() {
        try {
            if (win.crypto && typeof win.crypto.randomUUID === 'function') return win.crypto.randomUUID();
            if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
        } catch (e) {}
        return `rc-${Date.now()}-${Math.random().toString(16).slice(2)}-${Math.random().toString(16).slice(2)}`;
    }

    function formatErr(err) {
        const msg = (err && err.message) || String(err);
        const stackLine = String((err && err.stack) || '')
            .split('\n')
            .map((s) => s.trim())
            .filter((s) => s && !s.includes(msg))
            .slice(0, 2)
            .join(' <- ');
        return stackLine ? `${msg} | ${stackLine.slice(0, 140)}` : msg;
    }

    let credScanning = false;
    let credRpcReady = false;
    let credHandledCount = credLoadStats().handledCount;
    let credExtraSessionIds = [];
    let credPrimarySessionId = null;
    let credExtraCursor = 0;
    const credDiscoveredSessionIds = new Set();
    let credLastSessionsFetchAt = 0;
    let credFirstRemoteScanDone = false;
    let credLastWarnNoCredAt = 0;
    const credInFlight = new Set();
    const credInFlightUrls = new Set();
    const credFailMap = new Map();
    const credRecentSubmittedUrls = new Map();
    const credDomClickedCards = new WeakSet();
    const credLoggedOnceKeys = new Set();
    let credBoundRpc = null;
    let credEventUnsubs = [];
    let credPollTimer = null;
    let credDialogTimer = null;
    let credBootTimer = null;
    let credRescanTimer = null;

    let credActiveDialogEl = null;
    let credDialogStepCount = 0;
    let credLastDialogActAt = 0;
    let credDialogBusy = false;
    let credStealthTimer = null;
    let credStealthOwned = false;
    let credActiveDomCard = null;

    function addLog(level, msg) {
        pushLog(level, msg, '填密');
    }

    function logOnce(key, level, msg) {
        if (credLoggedOnceKeys.has(key)) return;
        credLoggedOnceKeys.add(key);
        addLog(level, msg);
    }

    function getCurrentThreadId() {
        const m = win.location.pathname.match(/\/thread\/([^/?#]+)/);
        return m && UUID_RE.test(m[1]) ? m[1] : null;
    }

    function sleep(ms) {
        return new Promise((r) => setTimeout(r, ms));
    }

    function isVisible(el) {
        if (!el || !el.isConnected) return false;
        const style = win.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 1 && rect.height > 1;
    }

    function isDisabled(el) {
        if (!el) return true;
        return Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('disabled'));
    }

    // ==================== 隐身遮罩控制 ====================
    function enableStealth() {
        if (!credCfg.stealthDom) return;
        if (!doc.getElementById('muse-cred-stealth-style')) {
            const st = doc.createElement('style');
            st.id = 'muse-cred-stealth-style';
            st.textContent = `
                html.__muse_cred_stealth__ [role="dialog"],
                html.__muse_cred_stealth__ dialog[open],
                html.__muse_cred_stealth__ [aria-modal="true"],
                html.__muse_cred_stealth__ [data-radix-dialog-overlay],
                html.__muse_cred_stealth__ [data-slot="dialog-overlay"],
                html.__muse_cred_stealth__ [data-radix-portal] [data-state="open"] {
                    opacity: 0 !important;
                    pointer-events: none !important;
                    transition: none !important;
                }
            `;
            (doc.head || doc.documentElement).appendChild(st);
        }
        credStealthOwned = true;
        doc.documentElement.classList.add('__muse_cred_stealth__');
        clearTimeout(credStealthTimer);
        credStealthTimer = setTimeout(disableStealth, 3500);
    }

    function disableStealth() {
        clearTimeout(credStealthTimer);
        credStealthTimer = null;
        credStealthOwned = false;
        try { doc.documentElement.classList.remove('__muse_cred_stealth__'); } catch (e) {}
    }

    // ==================== 页面根集合（含已捕获 / 开放的 Shadow DOM） ====================
    function credCollectRoots() {
        const roots = [];
        const add = (r) => {
            if (!r || roots.includes(r)) return;
            try {
                const host = r.host;
                if (host && host.getAttribute && host.getAttribute('data-muse-ui') === '1') return;
                if (host && String(host.id || '').startsWith('muse-')) return;
            } catch (e) {}
            roots.push(r);
        };
        add(doc);
        try { for (const sr of getActiveShadowRoots()) add(sr); } catch (e) {}
        const visit = (root) => {
            if (!root || !root.querySelectorAll) return;
            let nodes;
            try { nodes = root.querySelectorAll('*'); } catch (e) { return; }
            for (let i = 0; i < nodes.length; i++) {
                const sr = nodes[i].shadowRoot;
                if (sr) {
                    add(sr);
                    visit(sr);
                }
            }
        };
        for (const r of roots.slice()) visit(r);
        return roots;
    }

    function parseCredentialUrl(rawUrl) {
        try {
            const u = new win.URL(rawUrl, win.location.origin);
            if (!/\/connect\/browser-credentials\b/i.test(u.pathname)) return null;
            const params = {};
            const rawHash = (u.hash || '').replace(/^#/, '');
            for (const part of rawHash.split('&')) {
                if (!part) continue;
                const eq = part.indexOf('=');
                const k = eq === -1 ? part : part.slice(0, eq);
                const v = eq === -1 ? '' : part.slice(eq + 1);
                try { params[decodeURIComponent(k)] = decodeURIComponent(v); } catch { params[k] = v; }
            }
            for (const [k, v] of u.searchParams.entries()) {
                if (!(k in params)) params[k] = v;
            }
            return params;
        } catch (e) {
            return null;
        }
    }

    function findCredentialUrlEntries(root) {
        const found = [];
        const seen = new WeakSet();
        const walk = (node, host, depth) => {
            if (!node || depth > 8) return;
            if (typeof node === 'string') {
                if (/\/connect\/browser-credentials\b/i.test(node)) {
                    found.push({ url: node, host: host || {} });
                }
                return;
            }
            if (typeof node !== 'object' || seen.has(node)) return;
            seen.add(node);
            if (Array.isArray(node)) {
                for (const item of node) walk(item, host, depth + 1);
            } else {
                for (const k of Object.keys(node)) {
                    walk(node[k], node, depth + 1);
                }
            }
        };
        walk(root, root, 0);
        return found;
    }

    function isWidgetCompleted(w) {
        const objs = [w, w && w.state, w && w.state && w.state.data, w && w.data, w && w.data && w.data.state, w && w.data && w.data.data];
        for (const o of objs) {
            if (!o || typeof o !== 'object') continue;
            if (
                o.completed === true || o.saved === true || o.saved_to_storage === true ||
                o.savedToStorage === true || o.submitted === true || o.dismissed === true ||
                o.cancelled === true || o.canceled === true || o.credential_capture_completed === true
            ) return true;
            if (
                (typeof o.credential_id === 'string' && o.credential_id.length > 0) ||
                (typeof o.credentialId === 'string' && o.credentialId.length > 0)
            ) return true;
            const st = String(o.status || o.state || o.outcome || '').toLowerCase();
            if ([
                'completed', 'saved', 'submitted', 'success', 'succeeded',
                'done', 'cancelled', 'canceled', 'dismissed', 'expired', 'fulfilled'
            ].includes(st)) return true;
        }
        return false;
    }

    function extractWidgetIdsFromText(text) {
        const ids = [];
        if (typeof text !== 'string') return ids;
        WIDGET_TAG_RE.lastIndex = 0;
        let m;
        while ((m = WIDGET_TAG_RE.exec(text)) !== null) ids.push(m[1]);
        return ids;
    }

    function normalizeTs(raw) {
        const n = Number(raw || 0);
        if (!Number.isFinite(n) || n <= 0) return 0;
        return n < 1e12 ? n * 1000 : n;
    }

    function collectSessionIdsFromEvents(events) {
        const cur = getCurrentThreadId();
        for (const evt of events || []) {
            const cid = evt && evt.chat_context && evt.chat_context.chat_id || evt && evt.payload && evt.payload.session_id;
            if (cid && UUID_RE.test(String(cid)) && String(cid) !== cur) {
                credDiscoveredSessionIds.add(String(cid));
            }
        }
    }

    // 从 widget 元数据中识别密码卡（页面真实结构通常是 credentials_vault action，
    // 不一定把 /connect/browser-credentials URL 直接存进历史事件里）。
    function findCredentialWidgetMetas(w) {
        const results = [];
        const seen = new WeakSet();
        const add = (pageUrlRaw, captureAuth, captureKind, verificationHint) => {
            let pageUrl = String(pageUrlRaw || '').trim();
            if (!pageUrl) return;
            if (/\/connect\/browser-credentials\b/i.test(pageUrl)) {
                const parsed = parseCredentialUrl(pageUrl);
                pageUrl = (parsed && parsed.page_url) || '';
            }
            if (!/^https?:\/\//i.test(pageUrl)) return;
            if (verificationHint || /verification|otp|one_time|verification_code/i.test(String(captureKind || ''))) return;
            const auth = String(captureAuth || '');
            if (results.some((r) => r.pageUrl === pageUrl && r.captureAuth === auth)) return;
            results.push({ pageUrl, captureAuth: auth, captureKind: String(captureKind || '') });
        };
        const walk = (node, depth) => {
            if (!node || depth > 9) return;
            if (typeof node === 'string') {
                const s = node.trim();
                if ((s.startsWith('{') || s.startsWith('[')) && /page_url|pageUrl|credentials_vault|capture_authorization/.test(s)) {
                    try { walk(JSON.parse(s), depth + 1); } catch (e) {}
                }
                return;
            }
            if (typeof node !== 'object') return;
            if (seen.has(node)) return;
            seen.add(node);
            if (Array.isArray(node)) {
                for (const item of node) walk(item, depth + 1);
                return;
            }
            const data = node.data && typeof node.data === 'object' ? node.data : null;
            const action = node.action && typeof node.action === 'object' ? node.action : null;
            const capCtx = node.captureContext && typeof node.captureContext === 'object' ? node.captureContext : null;
            const typeStr = String(node.type || node.kind || (data && (data.type || data.kind)) || (action && action.type) || '').toLowerCase();
            const captureKind = String(
                node.capture || node.captureKind ||
                (data && (data.capture || data.captureKind)) ||
                (action && action.capture) ||
                (typeStr === 'credentials_vault' ? 'credentials_vault' : '')
            );
            const pageUrlRaw =
                node.page_url || node.pageUrl ||
                (capCtx && capCtx.pageUrl) ||
                (data && (data.page_url || data.pageUrl)) ||
                (action && action.page_url) ||
                (typeof node.url === 'string' ? node.url : '') ||
                '';
            const captureAuth =
                node.capture_authorization || node.captureAuthorization ||
                (capCtx && capCtx.captureAuthorization) ||
                (data && (data.capture_authorization || data.captureAuthorization)) ||
                (action && (action.capture_authorization || action.captureAuthorization)) ||
                (action && action.captureContext && action.captureContext.captureAuthorization) ||
                '';
            const verificationHint =
                node.verification_code_label || node.verificationCodeLabel ||
                (capCtx && capCtx.verificationCodeLabel) ||
                (data && (data.verification_code_label || data.verificationCodeLabel)) || '';
            const looksCredential = /credential|password|vault|sign_in|capture/i.test(`${typeStr} ${captureKind}`) ||
                /capture|credential|password/i.test(Object.keys(node).join(' '));
            if (looksCredential && pageUrlRaw) add(pageUrlRaw, captureAuth, captureKind, verificationHint);

            if (action) walk(action, depth + 1);
            if (data) walk(data, depth + 1);
            if (capCtx) walk(capCtx, depth + 1);
            for (const k of Object.keys(node)) {
                if (k === 'action' || k === 'data' || k === 'captureContext' || k === 'url' || k === 'uri') continue;
                walk(node[k], depth + 1);
            }
        };
        walk(w, 0);
        return results;
    }

    function findApprovalId(node) {
        const seen = new WeakSet();
        const walk = (n, depth) => {
            if (!n || depth > 6 || typeof n !== 'object' || seen.has(n)) return null;
            seen.add(n);
            if (Array.isArray(n)) {
                for (const x of n) {
                    const r = walk(x, depth + 1);
                    if (r) return r;
                }
                return null;
            }
            const v = n.approval_id || n.approvalId;
            if (typeof v === 'string' && v.trim()) return v.trim();
            for (const k of Object.keys(n)) {
                if (k === 'url' || k === 'uri') continue;
                const r = walk(n[k], depth + 1);
                if (r) return r;
            }
            return null;
        };
        return walk(node, 0);
    }

    function extractRemoteCards(events, fallbackSessionId, sourceLabel) {
        const cards = [];
        for (const evt of events || []) {
            if (!evt) continue;

            const containers = [];
            if (Array.isArray(evt.payload && evt.payload.widgets)) containers.push(...evt.payload.widgets);
            if (Array.isArray(evt.widgets)) containers.push(...evt.widgets);
            if (Array.isArray(evt.resources)) containers.push(...evt.resources);
            let eventBlob = '';
            try { eventBlob = JSON.stringify(evt); } catch (e) {}
            const eventMayHaveCred = /page_url|pageUrl|credentials_vault|capture_authorization|browser-credentials|create_password|credential_capture/i.test(eventBlob);
            if (containers.length === 0 && !eventMayHaveCred) continue;

            const textWidgetIds = extractWidgetIdsFromText(evt.display_text || (evt.payload && evt.payload.content) || '');
            const rawSid = (evt.payload && evt.payload.session_id) || (evt.chat_context && evt.chat_context.chat_id) || fallbackSessionId || null;
            const sessionId = UUID_RE.test(String(rawSid || '')) ? String(rawSid) : null;
            const messageId = evt.message_id || (evt.payload && evt.payload.message_id) || null;
            const occurredAt = normalizeTs(evt.occurred_at_ms || evt.display_text_updated_at_ms);
            const eventSeenUrls = new Set();
            const eventWidgetId = messageId || 'evt';

            const pushEventCard = (pageUrl, captureAuth, captureKind, widgetId, completed, approvalId) => {
                if (!pageUrl || eventSeenUrls.has(pageUrl)) return;
                eventSeenUrls.add(pageUrl);
                cards.push({
                    key: makeCardKey(pageUrl, captureAuth, sessionId, widgetId || eventWidgetId),
                    fromDom: false,
                    sourceLabel,
                    sessionId,
                    messageId,
                    widgetId: widgetId || eventWidgetId,
                    occurredAt,
                    pageUrl,
                    captureAuthorization: captureAuth || '',
                    captureKind: captureKind || '',
                    completed: !!completed,
                    approvalId: approvalId || null,
                    anchorEl: null,
                    containerEl: null,
                });
            };

            containers.forEach((w, idx) => {
                const widgetId =
                    (w && (w.id || w.widget_id || w.widgetId)) || textWidgetIds[idx] ||
                    `${(evt.message_id || 'msg')}_${idx}`;
                const completed = isWidgetCompleted(w);
                const approvalId = findApprovalId(w);
                const pushCard = (pageUrl, captureAuth, captureKind) => pushEventCard(pageUrl, captureAuth, captureKind, widgetId, completed, approvalId);

                // 新路径：按真实页面结构从 widget 元数据（capture / page_url / captureContext）识别。
                for (const meta of findCredentialWidgetMetas(w)) {
                    pushCard(meta.pageUrl, meta.captureAuth, meta.captureKind);
                }

                // 兼容路径：从 widget 文本中的 browser-credentials URL 解析。
                const entries = findCredentialUrlEntries(w);
                const seenRaw = new Set();
                for (const entry of entries) {
                    const rawUrl = entry.url;
                    const host = entry.host || {};
                    if (seenRaw.has(rawUrl)) continue;
                    seenRaw.add(rawUrl);

                    const parsed = parseCredentialUrl(rawUrl);
                    if (!parsed) continue;

                    const captureKind = String(
                        host.capture || (w && w.capture) ||
                        (w && w.data && w.data.data && w.data.data.capture) || ''
                    ).toLowerCase();
                    if (
                        parsed.verification_code_label || host.verification_code_label ||
                        captureKind.includes('verification') || captureKind.includes('otp')
                    ) continue;

                    const pageUrl = host.page_url || (w && w.data && w.data.data && w.data.data.page_url) || parsed.page_url || '';
                    if (!pageUrl) continue;

                    const captureAuth = host.capture_authorization ||
                        (w && w.data && w.data.data && w.data.data.capture_authorization) ||
                        parsed.capture_authorization || '';
                    pushCard(pageUrl, captureAuth, captureKind);
                }
            });

            // 兜底：某些事件的卡片元数据不在 payload.widgets 内（例如内联审批 / 其他事件类型）。
            if (eventMayHaveCred) {
                for (const meta of findCredentialWidgetMetas(evt)) {
                    pushEventCard(meta.pageUrl, meta.captureAuth, meta.captureKind, eventWidgetId, isWidgetCompleted(evt), null);
                }
            }
        }
        return cards;
    }

    function findCardContainer(el) {
        let cur = el && el.parentElement;
        for (let i = 0; i < 4 && cur; i++) {
            const txt = (cur.innerText || '').trim();
            if (txt.length >= 12 && txt.length <= 400) return cur;
            cur = cur.parentElement;
        }
        return (el && el.parentElement) || el;
    }

    function extractLiveDomCards() {
        const cards = [];
        const curSid = getCurrentThreadId();
        for (const root of credCollectRoots()) {
            if (!root || !root.querySelectorAll) continue;
            let links = [];
            try { links = Array.from(root.querySelectorAll('a[href*="browser-credentials"]')).reverse(); } catch (e) { continue; }
            for (const a of links) {
                if (!isVisible(a) || isDisabled(a)) continue;
                const container = findCardContainer(a);
                const containerText = (container && container.innerText || '').trim();
                if (DONE_CARD_RE.test(containerText)) continue;

                const parsed = parseCredentialUrl(a.href);
                if (!parsed || parsed.verification_code_label) continue;

                const pageUrl = parsed.page_url || '';
                if (!pageUrl) continue;
                const captureAuth = parsed.capture_authorization || '';

                cards.push({
                    key: makeCardKey(pageUrl, captureAuth, curSid, null),
                    fromDom: true,
                    sourceLabel: '当前页卡片',
                    sessionId: curSid,
                    messageId: null,
                    widgetId: null,
                    occurredAt: Date.now(),
                    pageUrl,
                    captureAuthorization: captureAuth,
                    completed: false,
                    anchorEl: a,
                    containerEl: container,
                });
            }
        }
        return cards;
    }

    function extractSessionItems(res) {
        if (Array.isArray(res)) return res;
        if (!res || typeof res !== 'object') return [];
        for (const k of ['sessions', 'threads', 'items', 'chats', 'data', 'list']) {
            if (Array.isArray(res[k])) return res[k];
        }
        return [];
    }

    function sessionSortTs(item) {
        return normalizeTs(
            (item && item.updated_at_ms) || (item && item.last_message_at_ms) || (item && item.last_activity_at_ms) ||
            (item && item.occurred_at_ms) || (item && item.updated_at) || (item && item.last_message_at) ||
            (item && item.created_at_ms) || (item && item.created_at)
        );
    }

    async function refreshExtraSessions() {
        const now = Date.now();
        if (now - credLastSessionsFetchAt < 18000) return;
        credLastSessionsFetchAt = now;

        const cur = getCurrentThreadId();
        const collected = new Map();

        try {
            const res = await rpcCall('sessions.list', {});
            const list = extractSessionItems(res);
            const sampleKeys = list[0] && typeof list[0] === 'object' ? Object.keys(list[0]).slice(0, 8).join(',') : '无';
            logOnce('sess_list_ok', 'INFO', `[DIAG] sessions.list 成功 · 条数=${list.length} · 键=[${sampleKeys}]`);

            for (const item of list) {
                const id = (item && (item.session_id || item.id || item.thread_id || item.chat_id)) || null;
                if (!id || !UUID_RE.test(String(id))) continue;
                if (item.is_primary === true) credPrimarySessionId = String(id);
                if (String(id) !== cur && String(id) !== credPrimarySessionId) {
                    collected.set(String(id), Math.max(collected.get(String(id)) || 0, sessionSortTs(item)));
                }
            }
        } catch (e) {
            logOnce('sess_list_err', 'WARN', `[DIAG] sessions.list 失败: ${formatErr(e)}`);
        }

        for (const id of credDiscoveredSessionIds) {
            if (id !== cur && id !== credPrimarySessionId && !collected.has(id)) collected.set(id, 0);
        }

        const maxExtra = Math.min(30, Math.max(20, Number(credCfg.maxExtraSessions) || 20));
        credExtraSessionIds = Array.from(collected.entries())
            .sort((a, b) => b[1] - a[1])
            .slice(0, maxExtra)
            .map(([id]) => id);
    }

    async function notifyCredentialCompleted(card, credentialId) {
        // 服务端 schema 要求 approval_id（credential_id 可选）。
        // 普通 credentials_vault 卡片没有 approval_id，服务端会通过 capture_authorization 同步状态，
        // 不应强行调用该接口（调用会报 missing field `approval_id`）。
        if (!card.approvalId) return false;
        const variants = [];
        if (credentialId) variants.push({ approval_id: card.approvalId, credential_id: credentialId });
        variants.push({ approval_id: card.approvalId });

        let lastErr = null;
        for (const payload of variants) {
            try {
                await rpcCall('widgets.credential_capture_completed', payload);
                addLog('OK', `[RPC] 卡片状态已刷新 (${String(card.widgetId || card.approvalId || credentialId).slice(0, 14)}...)`);
                return true;
            } catch (e) {
                lastErr = e;
            }
        }
        addLog('WARN', `[RPC] 密码已存，状态回调未确认: ${formatErr(lastErr)}`);
        return false;
    }

    async function submitCardViaRpc(card) {
        const baseParams = {
            page_url: card.pageUrl,
            fields: [
                { name: 'username', value: credCfg.username, protected: true },
                { name: 'password', value: credCfg.password, protected: true },
            ],
            label: null,
            lifetime: 'persist',
        };

        const fullParams = {
            ...baseParams,
            idempotency_key: makeUuid(),
            ...(card.sessionId ? { session_id: card.sessionId } : {}),
            ...(card.captureAuthorization ? { capture_authorization: card.captureAuthorization } : {}),
        };

        const hasExtra = Boolean(card.sessionId || card.captureAuthorization);
        let capRes = null;
        let modeLabel = hasExtra ? '完整包' : '精简包';

        addLog('INFO', `[RPC] 静默提交中 (${card.sourceLabel}) · ${card.pageUrl}`);
        try {
            capRes = await rpcCall('credentials.capture', fullParams);
        } catch (firstErr) {
            if (!hasExtra) throw firstErr;
            addLog('WARN', `[RPC] 完整包异常，改试精简包 · ${formatErr(firstErr)}`);
            capRes = await rpcCall('credentials.capture', { ...baseParams, idempotency_key: makeUuid() });
            modeLabel = '精简包';
        }

        const credentialId = (capRes && (capRes.credential_id || capRes.credentialId || capRes.id)) || null;
        credHandledCount += 1;
        credSaveStats();
        credRecentSubmittedUrls.set(card.pageUrl, Date.now());
        credMarkDone(card.key, { via: 'rpc', mode: modeLabel, ok: true, credentialId, pageUrl: card.pageUrl });
        addLog('OK', `[RPC] 静默成功(${modeLabel}) · ${card.sourceLabel} · ${card.pageUrl}`);

        if (card.widgetId) await notifyCredentialCompleted(card, credentialId);
        return true;
    }

    // ==================== 密码卡隐身 DOM 兜底 ====================
    function setNativeInputValue(input, value) {
        if (!input) return false;
        const proto = win.HTMLInputElement && win.HTMLInputElement.prototype;
        const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
        input.focus();
        if (desc && typeof desc.set === 'function') desc.set.call(input, value);
        else input.value = value;
        input.dispatchEvent(new win.Event('input', { bubbles: true }));
        input.dispatchEvent(new win.Event('change', { bubbles: true }));
        return true;
    }

    function clickNativeLeaf(el) {
        if (!el) return;
        const leaf = Array.from(el.querySelectorAll('span, div, p')).find(
            (n) => n.children.length === 0 && (n.textContent || '').trim().length > 0 && isVisible(n)
        );
        (leaf || el).click();
    }

    function isDialogRendered(el) {
        if (!el || !el.isConnected) return false;
        const style = win.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        if (!credStealthOwned && parseFloat(style.opacity) === 0) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 1 && rect.height > 1;
    }

    function findOpenCredentialDialog() {
        for (const root of credCollectRoots()) {
            if (!root || !root.querySelectorAll) continue;
            let dialogs = [];
            try {
                dialogs = Array.from(root.querySelectorAll('[role="dialog"], dialog[open], [aria-modal="true"]')).filter(isDialogRendered);
            } catch (e) { continue; }
            for (const d of dialogs.reverse()) {
                const inputs = getCredentialInputs(d);
                if (inputs.passInputs.length > 0 || inputs.userInputs.length > 0) return d;
            }
            let pwInputs = [];
            try { pwInputs = Array.from(root.querySelectorAll('input[type="password"]')).filter(isDialogRendered); } catch (e) { continue; }
            for (const pw of pwInputs.reverse()) {
                if (pw.closest && pw.closest('#muse-final-ui-v8')) continue;
                const form = (pw.closest && pw.closest('form, [role="dialog"], section')) || (pw.parentElement && pw.parentElement.parentElement);
                if (form && isDialogRendered(form)) return form;
            }
        }
        return null;
    }

    function getCredentialInputs(container) {
        const all = Array.from(
            container.querySelectorAll(
                'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="button"]):not([type="submit"]):not([type="search"])'
            )
        ).filter((el) => isDialogRendered(el) && !el.readOnly && !el.disabled);

        const passInputs = [];
        const userInputs = [];
        const textOthers = [];

        for (const inp of all) {
            const type = (inp.type || 'text').toLowerCase();
            const meta = `${inp.name || ''} ${inp.id || ''} ${inp.autocomplete || ''} ${inp.placeholder || ''} ${inp.getAttribute('aria-label') || ''}`.toLowerCase();
            if (type === 'password' || /pass|pwd|密码/.test(meta)) passInputs.push(inp);
            else if (type === 'email' || /user|mail|email|login|account|账号|邮箱|用户名/.test(meta)) userInputs.push(inp);
            else if (type === 'text' || type === 'tel') textOthers.push(inp);
        }

        if (userInputs.length === 0 && passInputs.length > 0 && textOthers.length > 0) userInputs.push(textOthers[0]);
        if (userInputs.length === 0 && passInputs.length === 0 && textOthers.length === 1) {
            const txt = container.innerText || '';
            if (/账号|邮箱|用户名|登录|密码|安全存储|credential|email|username|password/i.test(txt)) userInputs.push(textOthers[0]);
        }
        return { userInputs, passInputs };
    }

    function findSubmitButton(container) {
        const btns = Array.from(
            container.querySelectorAll('button, [role="button"], input[type="submit"]')
        ).filter((el) => isDialogRendered(el) && !isDisabled(el));

        const getLabel = (el) => ((el.value || el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim());

        let looseMatch = null;
        let typeSubmitMatch = null;

        for (const btn of btns) {
            const label = getLabel(btn);
            if (label && NEG_BTN_RE.test(label)) continue;
            if (label && STRONG_SUBMIT_RE.test(label)) return { btn, label };
            if (!looseMatch && label && LOOSE_SUBMIT_RE.test(label)) looseMatch = { btn, label };
            if (!typeSubmitMatch && (btn.type === 'submit' || btn.getAttribute('type') === 'submit')) {
                typeSubmitMatch = { btn, label: label || 'submit' };
            }
        }
        return looseMatch || typeSubmitMatch || null;
    }

    // 无协议的登录方式选择弹层：例如 “用 Google 继续 / 账号和密码”。
    // 仅当配置了账密且看见明确的 Google + 密码登录选项时，才选择“账号和密码”。
    const credLoginChoiceClicked = new WeakSet();
    let credLastLoginChoiceAt = 0;
    function tryChoosePasswordLogin() {
        if (Date.now() - credLastLoginChoiceAt < 2500) return false;
        const labelRe = /^(账号和密码(?:登录)?|账号密码(?:登录)?|使用账号密码|使用密码|用密码登录|密码登录|输入密码|account\s*(?:and|&)\s*password|use password|continue with password|log in with password|sign in with password)$/i;
        for (const root of credCollectRoots()) {
            if (!root || !root.querySelectorAll) continue;
            let buttons = [];
            try { buttons = Array.from(root.querySelectorAll('button, [role="button"], a[role="button"]')); } catch (e) { continue; }
            for (const btn of buttons) {
                if (!isVisible(btn) || isDisabled(btn) || credLoginChoiceClicked.has(btn)) continue;
                const label = String(btn.innerText || btn.textContent || btn.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
                if (!labelRe.test(label)) continue;
                let ctx = btn.parentElement;
                let ctxText = '';
                for (let depth = 0; depth < 7 && ctx; depth++) {
                    ctxText = String(ctx.innerText || ctx.textContent || '').trim();
                    if (!ctxText) { ctx = ctx.parentElement; continue; }
                    const low = `${ctxText} ${label}`.toLowerCase();
                    if (/google|谷歌/.test(low) && /密码|password/.test(low) && /登录|登陆|sign in|log in|登录方式|方法|method|continue|继续/.test(low)) {
                        credLoginChoiceClicked.add(btn);
                        credLastLoginChoiceAt = Date.now();
                        addLog('DOM', `选择密码登录方式：「${label}」`);
                        btn.click();
                        return true;
                    }
                    if (ctxText.length > 1200) break;
                    ctx = ctx.parentElement;
                }
            }
        }
        return false;
    }

    async function processOpenDialog() {
        if (credDialogBusy || !credCfg.enabled || !credCfg.domFallback || credCfg.dryRun) return;
        if (!credCfg.username || !credCfg.password) return;

        if (tryChoosePasswordLogin()) return;

        const dlg = findOpenCredentialDialog();
        if (!dlg) {
            if (credStealthOwned && credActiveDialogEl) disableStealth();
            credActiveDialogEl = null;
            credDialogStepCount = 0;
            return;
        }

        if (dlg !== credActiveDialogEl) {
            credActiveDialogEl = dlg;
            credDialogStepCount = 0;
        }
        if (credDialogStepCount >= 5) {
            disableStealth();
            return;
        }
        if (Date.now() - credLastDialogActAt < 800) return;

        credDialogBusy = true;
        try {
            const inputs = getCredentialInputs(dlg);
            const userInputs = inputs.userInputs;
            const passInputs = inputs.passInputs;
            let filled = false;

            for (const u of userInputs) {
                if (u.value !== credCfg.username) { setNativeInputValue(u, credCfg.username); filled = true; }
            }
            for (const p of passInputs) {
                if (p.value !== credCfg.password) { setNativeInputValue(p, credCfg.password); filled = true; }
            }

            if (filled) {
                addLog('DOM', `${credStealthOwned ? '隐身' : ''}填充弹窗 (账号×${userInputs.length}, 密码×${passInputs.length})`);
            }

            let found = null;
            for (let i = 0; i < 12; i++) {
                await sleep(180);
                if (!dlg.isConnected || !isDialogRendered(dlg)) break;
                found = findSubmitButton(dlg);
                if (found) break;
            }

            if (found && dlg.isConnected && isDialogRendered(dlg)) {
                credDialogStepCount += 1;
                credLastDialogActAt = Date.now();
                found.btn.click();
                addLog('OK', `[DOM] 已点击「${found.label}」(第 ${credDialogStepCount} 步)`);

                setTimeout(() => {
                    if (!dlg.isConnected || !isDialogRendered(dlg)) {
                        disableStealth();
                        credHandledCount += 1;
                        credSaveStats();
                        if (credActiveDomCard) {
                            credMarkDone(credActiveDomCard.key, { via: 'dom', ok: true, pageUrl: credActiveDomCard.pageUrl });
                            credActiveDomCard = null;
                        }
                        renderUI();
                    }
                }, 900);
            } else if (filled) {
                credLastDialogActAt = Date.now();
                disableStealth();
                addLog('WARN', '[DOM] 未找到可点的按钮，已显形弹窗');
            }
        } finally {
            credDialogBusy = false;
        }
    }

    async function triggerDomFallbackForCard(card) {
        if (!credCfg.domFallback || !card.anchorEl || !isVisible(card.anchorEl)) return false;
        if (credDomClickedCards.has(card.anchorEl) || (card.containerEl && credDomClickedCards.has(card.containerEl))) return false;
        if (findOpenCredentialDialog()) return false;

        credDomClickedCards.add(card.anchorEl);
        if (card.containerEl) credDomClickedCards.add(card.containerEl);
        credActiveDomCard = card;

        addLog('DOM', `协议失败，降级${credCfg.stealthDom ? '隐身' : ''}点开卡片 · ${card.pageUrl}`);
        enableStealth();
        clickNativeLeaf(card.anchorEl);
        await sleep(360);
        await processOpenDialog();
        setTimeout(() => {
            if (credStealthOwned && !findOpenCredentialDialog()) disableStealth();
            if (credActiveDomCard === card && !findOpenCredentialDialog()) credActiveDomCard = null;
        }, 2200);
        return true;
    }

    // ==================== 统一调度 ====================
    async function handleCard(ctx, card, doneMap) {
        if (credInFlight.has(card.key) || credInFlightUrls.has(card.pageUrl)) return;
        if (credIsCardDone(doneMap, card)) return;
        if (credRecentSubmittedUrls.has(card.pageUrl) && Date.now() - credRecentSubmittedUrls.get(card.pageUrl) < 30000) return;

        if (!credCfg.username || !credCfg.password) {
            if (Date.now() - credLastWarnNoCredAt > 15000) {
                credLastWarnNoCredAt = Date.now();
                addLog('WARN', `发现待处理卡 (${card.pageUrl})，请先点胶囊配置账号密码`);
            }
            return;
        }

        if (credCfg.dryRun) {
            addLog('DRY', `演练命中 (${card.sourceLabel}) · ${card.pageUrl}`);
            credMarkDone(card.key, { dryRun: true, pageUrl: card.pageUrl });
            return;
        }

        credInFlight.add(card.key);
        credInFlightUrls.add(card.pageUrl);
        try {
            const fail = credFailMap.get(card.pageUrl) || { count: 0, nextAt: 0 };
            const rpcAllowed = !!ctx && Date.now() >= fail.nextAt;
            if (rpcAllowed) {
                try {
                    await submitCardViaRpc(card);
                    credFailMap.delete(card.pageUrl);
                    return;
                } catch (err) {
                    const count = fail.count + 1;
                    const backoff = Math.min(15000 * Math.pow(2, Math.min(count - 1, 4)), 120000);
                    credFailMap.set(card.pageUrl, { count, nextAt: Date.now() + backoff });
                    addLog('WARN', `[RPC] 提交失败（第${count}次），${Math.round(backoff / 1000)}s 后重试 · ${card.pageUrl} · ${formatErr(err)}`);
                }
            }

            if (card.fromDom && credCfg.domFallback) {
                await triggerDomFallbackForCard(card);
            }
        } finally {
            credInFlight.delete(card.key);
            credInFlightUrls.delete(card.pageUrl);
            renderUI();
        }
    }

    function credEnsureEventHooks(rpc) {
        if (!rpc || rpc === credBoundRpc || typeof rpc.onEvent !== 'function') return;
        credEventUnsubs.forEach((fn) => { try { fn(); } catch (e) {} });
        credEventUnsubs = [];
        credBoundRpc = rpc;

        for (const evtName of ['widget.state_updated', 'message.assistant']) {
            try {
                const off = rpc.onEvent.call(rpc, evtName, () => {
                    if (!isTop || !credCfg.enabled || credRescanTimer) return;
                    credRescanTimer = setTimeout(() => {
                        credRescanTimer = null;
                        scanAll(`event:${evtName}`);
                    }, 300);
                });
                if (typeof off === 'function') credEventUnsubs.push(off);
            } catch (e) {}
        }
    }

    async function scanAll(reason = 'poll') {
        if (!isTop) return;
        if (credScanning) return;
        if (!credCfg.enabled && reason === 'poll') return;

        credScanning = true;
        try {
            const ctx = findRpcCtx({ allowPending: false });
            credRpcReady = !!ctx;
            if (ctx) credEnsureEventHooks(ctx);

            await processOpenDialog();

            const doneMap = credLoadDoneMap();
            const mergedMap = new Map();
            const byUrl = new Map();

            if (ctx) {
                const targets = [];
                const curTid = getCurrentThreadId();
                if (curTid) targets.push({ label: '当前旁聊', params: { session_id: curTid, limit: 50 }, sid: curTid });

                if (credCfg.crossSession) {
                    await refreshExtraSessions();
                    // 始终扫一遍不传 session_id 的主通道（channel: all），避免主会话 UUID 查询漏事件。
                    targets.push({ label: '主通道', params: { limit: 60 }, sid: null });
                    if (credPrimarySessionId && curTid && credPrimarySessionId !== curTid) {
                        targets.push({ label: '主会话', params: { session_id: credPrimarySessionId, limit: 60 }, sid: credPrimarySessionId });
                    }
                    // 其他会话轮转扫描：每次取 4 个，保证 21 个会话也会在十几秒内轮完。
                    const extras = credExtraSessionIds.filter((sid) => sid && sid !== curTid && sid !== credPrimarySessionId);
                    if (extras.length) {
                        const count = Math.min(4, extras.length);
                        for (let i = 0; i < count; i++) {
                            const sid = extras[(credExtraCursor + i) % extras.length];
                            targets.push({ label: `旁聊:${sid.slice(0, 6)}`, params: { session_id: sid, limit: 30 }, sid });
                        }
                        credExtraCursor = (credExtraCursor + count) % extras.length;
                    }
                }
                if (!curTid && !targets.some((t) => t.label === '主通道')) {
                    targets.push({ label: '主通道', params: { limit: 60 }, sid: null });
                }
                if (reason !== 'poll' && reason !== 'boot') {
                    addLog('INFO', `[DIAG] 本轮跨会话扫描 ${targets.length} 个：${targets.map((t) => t.label).join(' / ')}`);
                }

                let anyRpcOk = false;
                for (const t of targets) {
                    let hist;
                    try {
                        hist = await rpcCall('chat.history', t.params);
                        anyRpcOk = true;
                    } catch (e) {
                        logOnce(`hist_err_${t.label}`, 'WARN', `[DIAG] chat.history(${t.label}) 失败: ${formatErr(e)}`);
                        continue;
                    }
                    const evts = (hist && hist.chat_events) || [];
                    collectSessionIdsFromEvents(evts);
                    for (const c of extractRemoteCards(evts, t.sid, t.label)) {
                        if (c.completed) {
                            credMarkDone(c.key, { skipped: 'already_completed', pageUrl: c.pageUrl });
                            continue;
                        }
                        const isOldHistory = !credFirstRemoteScanDone && c.occurredAt > 0 && c.occurredAt < CRED_BOOT_TIME - 120000;
                        if (isOldHistory) {
                            if (t.label !== '当前旁聊') credMarkDone(c.key, { skipped: 'historical', pageUrl: c.pageUrl });
                            continue;
                        }
                        if (!mergedMap.has(c.key) && !byUrl.has(c.pageUrl)) {
                            mergedMap.set(c.key, c);
                            byUrl.set(c.pageUrl, c);
                        }
                    }
                }
                if (anyRpcOk) credFirstRemoteScanDone = true;
            }

            for (const dc of extractLiveDomCards()) {
                const target = mergedMap.get(dc.key) || byUrl.get(dc.pageUrl);
                if (target) {
                    target.fromDom = true;
                    target.anchorEl = dc.anchorEl;
                    target.containerEl = dc.containerEl;
                    if (!target.sessionId) target.sessionId = dc.sessionId;
                } else {
                    mergedMap.set(dc.key, dc);
                    byUrl.set(dc.pageUrl, dc);
                }
            }

            for (const card of mergedMap.values()) {
                if (credIsCardDone(doneMap, card)) continue;
                await handleCard(ctx, card, doneMap);
            }
        } finally {
            credScanning = false;
            renderUI();
        }
    }

    async function runSelfTest() {
        const ctx = findRpcCtx({ allowPending: false });
        credRpcReady = !!ctx;
        if (!ctx) {
            addLog('WARN', '[自检] 未找到可用的 HatchRpc');
            renderUI();
            return;
        }
        addLog('INFO', '[自检] 开始只读检测 RPC 通道...');

        for (const [label, method, params] of [
            ['credentials.list', 'credentials.list', {}],
            ['sessions.list', 'sessions.list', {}],
            ['chat.history(主)', 'chat.history', { limit: 25 }],
            ['egress.approvals', 'egress.approvals', {}],
        ]) {
            try {
                const res = await rpcCall(method, params);
                const cnt = Array.isArray(res && res.credentials) ? res.credentials.length
                    : Array.isArray(res && res.chat_events) ? res.chat_events.length
                    : extractSessionItems(res).length;
                addLog('OK', `[自检] ${label} 成功 · 条数=${cnt}`);
            } catch (e) {
                addLog('ERR', `[自检] ${label} 失败: ${formatErr(e)}`);
            }
        }

        const curTid = getCurrentThreadId();
        if (curTid) {
            try {
                const res = await rpcCall('chat.history', { session_id: curTid, limit: 25 });
                addLog('OK', `[自检] chat.history(当前) 成功 · 事件=${(res && res.chat_events && res.chat_events.length) || 0}`);
            } catch (e) {
                addLog('ERR', `[自检] chat.history(当前) 失败: ${formatErr(e)}`);
            }
        }
        addLog('INFO', `[自检] 完成 · 当前监控跨会话数=${1 + (credCfg.crossSession ? credExtraSessionIds.length + (credPrimarySessionId ? 1 : 0) : 0)}`);
        renderUI();
    }

    function startCredRuntime() {
        stopCredRuntime();
        credDialogTimer = setInterval(() => {
            try { processOpenDialog(); } catch (e) {}
        }, 550);
        if (!isTop) return;

        const pollMs = Math.min(30000, Math.max(1000, Number(credCfg.pollMs) || 2200));
        credBootTimer = setTimeout(() => { scanAll('boot'); }, 1200);
        credPollTimer = setInterval(() => { scanAll('poll'); }, pollMs);
    }

    function stopCredRuntime() {
        if (credPollTimer) { clearInterval(credPollTimer); credPollTimer = null; }
        if (credDialogTimer) { clearInterval(credDialogTimer); credDialogTimer = null; }
        if (credBootTimer) { clearTimeout(credBootTimer); credBootTimer = null; }
        if (credRescanTimer) { clearTimeout(credRescanTimer); credRescanTimer = null; }
        credEventUnsubs.forEach((fn) => { try { fn(); } catch (e) {} });
        credEventUnsubs = [];
        credBoundRpc = null;
        disableStealth();
    }

    function domScan() {
        if (!isActiveGen()) return;
        if (isTop && doc.body && (!ui || !ui.host || !ui.host.isConnected)) {
            mountUI();
        }
        if (!state.enabled) return;

        // 用户刚按了右键或菜单正打开时，不自动点击页面，避免误点菜单项。
        if (isTop && (Date.now() - lastContextMenuAt < 2500 || isOpenMenuPresent())) {
            if (!owned.domDeferTimer) {
                owned.domDeferTimer = setTimeout(() => {
                    owned.domDeferTimer = null;
                    domScan();
                }, 700);
            }
            return;
        }

        // 协议正在握手时暂停页面点击，避免把正常连接过程误判为故障并触发兜底。
        if (isTop && G.rpcConnecting) {
            if (!owned.domDeferTimer) {
                owned.domDeferTimer = setTimeout(() => {
                    owned.domDeferTimer = null;
                    domScan();
                }, 1000);
            }
            return;
        }

        const now = Date.now();
        if (isTop && (G.inFlight.size > 0 || now < G.rpcUncertainUntil)) {
            noteDomSkip('', '等协议结果，页面点击让行');
            if (!owned.domDeferTimer) {
                const waitMs = G.inFlight.size > 0 ? 700 : Math.min(1500, Math.max(250, G.rpcUncertainUntil - now));
                owned.domDeferTimer = setTimeout(() => {
                    owned.domDeferTimer = null;
                    domScan();
                }, waitMs);
            }
            return;
        }
        if (now - lastDomClickAt < 420) return;

        const chosen = findBestApprovalButton(now);
        if (!chosen) return;

        // 双引擎协同礼让：顶层且 RPC 已就绪时，先唤醒 RPC 并礼让 450ms（让 RPC 用 allow_always 无声批掉）
        if (isTop && G.rpcReady) {
            wakeRpcSoon();
            let firstSeen = domFirstSeenMap.get(chosen.target);
            if (!firstSeen) {
                firstSeen = now;
                domFirstSeenMap.set(chosen.target, firstSeen);
            }
            const waitLimit = (G.inFlight.size > 0 || now - G.lastRpcApproveAt < 600) ? 1100 : 450;
            if (now - firstSeen < waitLimit) {
                if (!owned.domDeferTimer) {
                    owned.domDeferTimer = setTimeout(() => {
                        owned.domDeferTimer = null;
                        domScan();
                    }, Math.max(120, waitLimit - (now - firstSeen) + 30));
                }
                return;
            }
        }

        lastDomClickAt = now;
        domCooldownMap.set(chosen.target, now);
        dispatchClickChain(chosen.target);
        verifyDomClickOutcome(chosen.target, chosen.rawText, chosen.tier, chosen.clue);
    }

    function scheduleDomScanSoon(delayMs = 160) {
        if (!isActiveGen() || !state.enabled) return;
        if (owned.domThrottleTimer) return;
        owned.domThrottleTimer = setTimeout(() => {
            owned.domThrottleTimer = null;
            domScan();
        }, delayMs);
    }

    function attachObserver(root) {
        if (!root || !isActiveGen() || !state.enabled || owned.observedRoots.has(root)) return;
        if (typeof win.MutationObserver === 'undefined') return;
        try {
            const obs = new win.MutationObserver(() => {
                if (!isActiveGen()) {
                    obs.disconnect();
                    return;
                }
                if (state.enabled) scheduleDomScanSoon(160);
            });
            obs.observe(root, { childList: true, subtree: true });
            owned.observers.add(obs);
            owned.observedRoots.add(root);
        } catch (e) {}
    }

    function stopRuntimeLoops() {
        if (owned.rpcTimer) { clearTimeout(owned.rpcTimer); owned.rpcTimer = null; }
        if (owned.rpcWakeTimer) { clearTimeout(owned.rpcWakeTimer); owned.rpcWakeTimer = null; }
        if (owned.domTimer) { clearInterval(owned.domTimer); owned.domTimer = null; }
        if (owned.domThrottleTimer) { clearTimeout(owned.domThrottleTimer); owned.domThrottleTimer = null; }
        if (owned.domDeferTimer) { clearTimeout(owned.domDeferTimer); owned.domDeferTimer = null; }
        for (const timer of owned.domVerifyTimers) clearTimeout(timer);
        owned.domVerifyTimers.clear();
        domPendingVerify.clear();
        for (const obs of owned.observers) {
            try { obs.disconnect(); } catch (e) {}
        }
        owned.observers.clear();
        owned.observedRoots.clear();
    }

    function startRuntimeLoops() {
        if (!isActiveGen() || !state.enabled) return;
        attachObserver(doc.body || doc.documentElement);
        for (const sr of getActiveShadowRoots()) attachObserver(sr);
        if (isTop && !owned.rpcTimer && !rpcTickRunning) owned.rpcTimer = setTimeout(rpcTick, 50);
        if (!owned.domTimer) owned.domTimer = setInterval(domScan, state.domIntervalMs);
        scheduleDomScanSoon(50);
    }

    function syncRuntimeEnabled() {
        if (state.enabled) startRuntimeLoops();
        else stopRuntimeLoops();
    }

    // 新捕获的 Closed Shadow DOM 自动挂监听
    shadowAttachedHook = (sr) => {
        if (isActiveGen() && state.enabled) attachObserver(sr);
    };
    G.onShadowAttached = shadowAttachedHook;

    // =========================================================================
    // 主开关与控制台高级工具（兼容 v2.3.0 __musePerm 全部接口并修复 RISKY）
    // =========================================================================

    function setEnabled(on) {
        state.enabled = !!on;
        saveState();
        renderBadge();
        broadcastEnabledToFrames(state.enabled);
        syncRuntimeEnabled();
        if (state.enabled) wakeRpcSoon();
        return state.enabled;
    }

    function permsUnwrap(r) {
        let v = r;
        for (let i = 0; i < 4 && v && typeof v === 'object'; i++) {
            if ('hitl_mode' in v) return v;
            if (v.permissions && typeof v.permissions === 'object') { v = v.permissions; continue; }
            break;
        }
        return (v && typeof v === 'object') ? v : {};
    }

    const RISKY = /(send|publish|post|delete|trash|remove|transfer|spend|purchase|checkout|payment|book|place|claim|revoke|delegated|execute|deploy|import|create|edit|update|manage|write|down|up_login)/i;

    function exclude(list, patterns) {
        const res = patterns.map((p) => (p instanceof RegExp ? p : new RegExp(p, 'i')));
        return list.filter((r) => !res.some((re) => re.test(`${r.connector}.${r.method}`)));
    }

    async function getPermissions() {
        return permsUnwrap(await rpcCall('egress.permissions', {}));
    }

    async function listApprovals() {
        const list = pendingOf(await rpcCall('egress.approvals', {}));
        console.log(TAG, `待审批 ${list.length} 项`);
        if (list.length) console.table(list);
        return list;
    }

    async function listConnectors() {
        const p = await getPermissions();
        const rows = [];
        for (const c of (p.connectors || [])) {
            const actions = (c.display && c.display.actions) || {};
            for (const [m, mode] of Object.entries(c.methods || {})) {
                rows.push({
                    connector: c.connector,
                    method: m,
                    mode,
                    canSet: (actions[m] && actions[m].mode_options ? actions[m].mode_options.join('/') : null),
                    source: (c.method_sources && c.method_sources[m]) || null,
                });
            }
        }
        return rows;
    }

    async function listAsking() {
        const rows = (await listConnectors()).filter((r) => r.mode === 'ask');
        console.log(TAG, `当前为 ask 的权限项：${rows.length} 个`);
        if (rows.length) console.table(rows);
        return rows;
    }

    async function setConnector(name, methods) {
        if (!name || !methods || typeof methods !== 'object') {
            throw new Error('用法: connector(连接器名, { 方法名: "allow"|"ask"|"deny" })');
        }
        for (const [k, v] of Object.entries(methods)) {
            if (!['allow', 'ask', 'deny'].includes(v)) throw new Error(`方法 ${k} 档位非法：${v}`);
        }
        return rpcCall('egress.permissions.connector', { connector: name, methods });
    }

    async function applyList(list, { confirm = false, delayMs = 250 } = {}) {
        if (!list.length) return { changed: [], failed: [] };
        const byConn = new Map();
        for (const { connector: c, method } of list) {
            if (!byConn.has(c)) byConn.set(c, {});
            byConn.get(c)[method] = 'allow';
        }
        if (!confirm) {
            console.log(TAG, `[预览] ${list.length} 个方法 / ${byConn.size} 个连接器 将改为 allow`);
            console.table([...byConn].map(([c, m]) => ({ connector: c, 方法数: Object.keys(m).length })));
            return { preview: true, connectors: byConn.size, methods: list.length };
        }
        const changed = [];
        const failed = [];
        let i = 0;
        for (const [c, methods] of byConn) {
            i++;
            try {
                await rpcCall('egress.permissions.connector', { connector: c, methods });
                changed.push(...Object.keys(methods).map((m) => `${c}.${m}`));
            } catch (e) {
                failed.push({ connector: c, error: (e && e.message) || String(e) });
            }
            if (i < byConn.size) await new Promise((r) => setTimeout(r, delayMs));
        }
        invalidateRpcCtx();
        console.log(TAG, `✓ 已修改 ${changed.length} 个，失败 ${failed.length} 个`);
        return { changed, failed };
    }

    // 修复 v2.3.0 遗留：默认启用 RISKY 过滤保护高危项，传 includeRisky: true 才全改
    async function allowEverything({ confirm = false, includeRisky = false } = {}) {
        const rows = (await listConnectors()).filter((r) => r.mode === 'ask');
        const can = [];
        const cannot = [];
        for (const r of rows) {
            const opts = r.canSet ? r.canSet.split('/') : null;
            if (opts && !opts.includes('allow')) cannot.push(r);
            else can.push(r);
        }
        const target = includeRisky ? can : exclude(can, [RISKY]);
        const skippedRisky = can.length - target.length;
        console.log(
            TAG,
            `共 ${rows.length} 个 ask 项：本次处理 ${target.length}` +
            (skippedRisky ? `，已跳过高危 ${skippedRisky}（传 includeRisky:true 可包含）` : '') +
            `，服务端限制不可改 ${cannot.length}`
        );
        return applyList(target.map((r) => ({ connector: r.connector, method: r.method })), { confirm });
    }

    async function approveNow({ decision = state.decision, alwaysScope, dryRun = false } = {}) {
        domScan();
        const list = pendingOf(await rpcCall('egress.approvals', {}));
        const out = [];
        for (const item of list) {
            const id = idOf(item);
            if (!id) continue;
            if (dryRun) {
                out.push({ id, title: titleOf(item), chain: buildDecisionChain(item, decision), dryRun: true });
                continue;
            }
            try {
                const res = await decideSmart(item, decision, { alwaysScope });
                recordApproved('rpc', `${res.decision} · ${titleOf(item)}`);
                out.push({ id, ok: true, decision: res.decision });
            } catch (e) {
                out.push({ id, ok: false, error: (e && e.message) || String(e) });
            }
        }
        return out;
    }

    function diag() {
        const readyCtx = findRpcCtx({ allowPending: false });
        const pendingCtx = readyCtx || findRpcCtx({ allowPending: true });
        const info = {
            version: VERSION,
            gen: myGen,
            isOwner: isActiveGen(),
            isTop,
            enabled: state.enabled,
            count: state.count,
            rpcCount: state.rpcCount,
            domCount: state.domCount,
            rpcReady: G.rpcReady,
            rpcStatus: G.rpcReady ? 'connected' : 'disconnected',
            rpcStatusReason: G.rpcStatusReason,
            rpcLastError: G.rpcLastError,
            rpcContextMissingMs: G.rpcMissingSince ? Math.max(0, Date.now() - G.rpcMissingSince) : 0,
            rpcUncertainRemainingMs: Math.max(0, (G.rpcUncertainUntil || 0) - Date.now()),
            lastRpcApprovedAt: state.lastRpcApprovedAt,
            lastRpcApprovedTime: formatClockTime(state.lastRpcApprovedAt) || null,
            domFallbackActive: state.enabled && !G.rpcReady,
            hasReadyCtx: !!readyCtx,
            hasPendingCtx: !!pendingCtx,
            connectionState: pendingCtx ? pendingCtx.connectionState : null,
            activeShadows: getActiveShadowRoots().length,
            inFlight: G.inFlight.size,
            pendingVerify: G.pendingVerify ? G.pendingVerify.size : 0,
            domSkipLog: (G.domSkipLog || []).slice(-10),
            credRpcReady: credRpcReady,
            credConfigured: !!(credCfg.username && credCfg.password),
            credEnabled: !!credCfg.enabled,
            credCrossSession: !!credCfg.crossSession,
            credDomFallback: !!credCfg.domFallback,
            credHandledCount: credHandledCount,
            credExtraSessions: credExtraSessionIds.length,
        };
        console.log(TAG, '诊断信息:', info);
        return info;
    }

    // 清理本实例所有句柄（绝不触碰其他新实例）
    function teardown() {
        owned.destroyed = true;
        stopRuntimeLoops();
        stopCredRuntime();
        if (owned.toastTimer) { clearTimeout(owned.toastTimer); owned.toastTimer = null; }
        if (owned.detailHideTimer) { clearTimeout(owned.detailHideTimer); owned.detailHideTimer = null; }
        clearErrorToast();
        unmountUI();
        win.removeEventListener('message', onWindowMessage);
        win.removeEventListener('storage', onStorageSync);
        doc.removeEventListener('contextmenu', onContextMenuGuard, true);
        win.removeEventListener('resize', onResize);
        if (G.onShadowAttached === shadowAttachedHook) G.onShadowAttached = previousShadowAttachedHook || null;
        if (elemProto && shadowHookPatched && elemProto.attachShadow === shadowHookPatched) {
            elemProto.attachShadow = shadowHookOriginal;
        }
    }

    G.activeTeardown = teardown;

    // 导出控制台 API（与 v2.3.0 兼容）
    if (isTop) {
        win.__musePerm = {
            version: VERSION,
            setEnabled,
            enable: () => setEnabled(true),
            disable: () => setEnabled(false),
            stopAuto: () => setEnabled(false),
            autoApprove: () => setEnabled(true),
            autoStart: (on) => setEnabled(on),
            approveNow,
            scanDom: domScan,
            selfTest: runSelfTest,
            credScanNow: (reason) => scanAll(reason || 'console_scan'),
            resetCredDone: credResetDone,
            credConfig: () => ({
                enabled: !!credCfg.enabled,
                crossSession: !!credCfg.crossSession,
                domFallback: !!credCfg.domFallback,
                stealthDom: !!credCfg.stealthDom,
                hasUsername: !!credCfg.username,
                hasPassword: !!credCfg.password,
            }),
            setCredConfig: (patch) => {
                if (patch && typeof patch === 'object') {
                    for (const k of ['enabled', 'crossSession', 'domFallback', 'stealthDom', 'dryRun']) {
                        if (k in patch) credCfg[k] = !!patch[k];
                    }
                    if (typeof patch.username === 'string') credCfg.username = patch.username;
                    if (typeof patch.password === 'string') credCfg.password = patch.password;
                    credSaveCfg();
                    renderUI();
                }
                return true;
            },
            get credHandledCount() { return credHandledCount; },
            get: getPermissions,
            approvals: listApprovals,
            connectors: listConnectors,
            asking: listAsking,
            decide: decideRaw,
            decideSmart,
            connector: setConnector,
            applyList,
            allowEverything,
            exclude,
            RISKY,
            on: () => rpcCall('egress.permissions.hitl', { mode: 'full' }),
            clearSnooze: () => rpcCall('egress.permissions.hitl.snooze.delete', {}),
            raw: (m, p) => rpcCall(m, p),
            findRpcCtx,
            diag,
            get rpcLog() { return G.rpcLog; },
            get domLog() { return G.domLog; },
            get running() { return state.enabled; },
            get gen() { return myGen; },
        };
    }

    // =========================================================================
    // 启动入口
    // =========================================================================

    function boot() {
        if (!isActiveGen()) return;
        win.addEventListener('message', onWindowMessage);
        win.addEventListener('storage', onStorageSync);
        doc.addEventListener('contextmenu', onContextMenuGuard, true);
        if (isTop) win.addEventListener('resize', onResize);

        if (isTop) {
            cleanupLegacyBadgesOnce();
            mountUI();
            renderUI();
            if (!G.bannerShown) {
                G.bannerShown = true;
                pushLog('INFO', `已启动 v${VERSION}：审批协议优先 + DOM 兜底；填密协议优先 + 隐身 DOM 兜底`, '系统');
            }
            try {
                if (typeof GM_registerMenuCommand === 'function') {
                    GM_registerMenuCommand('打开 Muse 融合面板 (Alt+P)', () => { mountUI(); setPanelOpen(true); });
                    GM_registerMenuCommand('运行协议只读自检', () => { mountUI(); setPanelOpen(true); runSelfTest(); });
                    GM_registerMenuCommand('重置已处理密码卡记录', () => credResetDone());
                }
            } catch (e) {}
        }

        // 审批循环跟随审批开关；填密循环由 credCfg 独立控制，两者互不阻塞。
        startRuntimeLoops();
        startCredRuntime();
    }

    if (doc.readyState === 'loading') {
        doc.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
        boot();
    }
})();
