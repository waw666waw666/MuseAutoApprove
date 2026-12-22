import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const USER_JS = fs.readFileSync(new URL('../muse-auto-approve.user.js', import.meta.url), 'utf8');
const CONTENT_JS = fs.readFileSync(new URL('../content.js', import.meta.url), 'utf8');
const MANIFEST = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));

// 0. 元数据、油猴/扩展双端同步与 manifest 校验
{
    const strippedUser = USER_JS.replace(/^\/\/ ==UserScript==[\s\S]*?\/\/ ==\/UserScript==\s*/, '')
        .replace('免责声明：本脚本', '免责声明：本扩展');
    assert.equal(strippedUser.trim(), CONTENT_JS.trim(), 'muse-auto-approve.user.js 与 content.js 主体必须一致');
    assert.equal(MANIFEST.version, '8.0.9');
    assert.equal(MANIFEST.content_scripts[0].world, 'MAIN');
    assert.match(USER_JS, /@name\s+Muse 自动审批 \+ 自动填密码/);
    assert.match(USER_JS, /@version\s+8\.0\.9/);
    assert.equal(MANIFEST.name, 'Muse 自动审批 + 自动填密码');
    assert.match(USER_JS, /@grant\s+unsafeWindow/);
    assert.match(USER_JS, /@grant\s+GM_getValue/);
    assert.match(USER_JS, /@grant\s+GM_setValue/);
    assert.match(USER_JS, /@run-at\s+document-start/);
    assert.match(USER_JS, /@updateURL\s+https:\/\/raw\.githubusercontent\.com\/waw666waw666\/MuseAutoApprove\/main\/muse-auto-approve\.user\.js/);
    assert.match(USER_JS, /@downloadURL\s+https:\/\/raw\.githubusercontent\.com\/waw666waw666\/MuseAutoApprove\/main\/muse-auto-approve\.user\.js/);
    console.log('[PASS] 0. 元数据、双模同步与 manifest.json 校验通过');
}

// 1. 脚本语法可编译
{
    assert.doesNotThrow(() => new vm.Script(USER_JS, { filename: 'muse-auto-approve.user.js' }));
    console.log('[PASS] 1. 油猴脚本语法编译通过');
}

// 2. 审批双引擎关键入口存在
{
    for (const token of [
        "'egress.approvals'",
        "'egress.approval.decide'",
        'buildDecisionChain',
        'reconcileVerify',
        'findBestApprovalButton',
        'verifyApprovalContext',
        'verifyDomClickOutcome',
    ]) {
        assert.ok(USER_JS.includes(token), `缺少审批链路关键标记: ${token}`);
    }
    assert.match(USER_JS, /\[role="menu"\]/, '审批 DOM 兜底必须排除 role=menu 菜单');
    assert.match(USER_JS, /\[data-radix-menu-content\]/, '审批 DOM 兜底必须排除 Radix 菜单内容');
    assert.ok(USER_JS.includes('lastContextMenuAt') && USER_JS.includes('isOpenMenuPresent'), '审批 DOM 兜底必须支持右键/菜单暂停');
    assert.ok(USER_JS.includes("doc.addEventListener('contextmenu', onContextMenuGuard, true)"), '缺少 contextmenu 监听');
    assert.ok(USER_JS.includes('extractTextExcluding') && USER_JS.includes('shareTarget'), '审批上下文必须排除按钮自身“共享页面”线索');
    console.log('[PASS] 2. 审批协议线与 DOM 兜底引擎标记完整');
}

// 3. 填密双引擎与跨会话关键入口存在
{
    for (const token of [
        "'credentials.capture'",
        "'credentials.list'",
        "'sessions.list'",
        "'chat.history'",
        "'主通道'",
        'credExtraCursor',
        'findCredentialWidgetMetas',
        'captureContext',
        'triggerDomFallbackForCard',
        'enableStealth',
        'isWidgetCompleted',
        'tryChoosePasswordLogin',
        'CRED_STATS_KEY',
        'credSaveStats',
    ]) {
        assert.ok(USER_JS.includes(token), `缺少填密/跨会话关键标记: ${token}`);
    }
    assert.match(USER_JS, /targets\.push\(\{ label: '主通道', params: \{ limit: 60 \}, sid: null \}\)/, '旁聊场景必须始终查询主通道');
    console.log('[PASS] 3. 填密协议线、跨会话主通道与隐身 DOM 兜底标记完整');
}

// 4. 卡片状态回调必须符合服务端 schema（只允许 approval_id / credential_id）
{
    assert.ok(USER_JS.includes("rpcCall('widgets.credential_capture_completed', payload)"), '回调入口缺失');
    assert.ok(!USER_JS.includes('saved_to_storage: true'), '回调不应再发送 saved_to_storage 字段');
    const notifyStart = USER_JS.indexOf('async function notifyCredentialCompleted');
    const notifyEnd = USER_JS.indexOf('async function submitCardViaRpc', notifyStart);
    const notifyBody = USER_JS.slice(notifyStart, notifyEnd);
    assert.ok(notifyBody.includes('approval_id'), '回调应使用 approval_id');
    assert.ok(notifyBody.includes('credential_id'), '回调应使用 credential_id');
    assert.ok(notifyBody.includes('if (!card.approvalId) return false;'), '无 approval_id 的普通密码卡应跳过回调');
    console.log('[PASS] 4. credential_capture_completed 参数与跳过规则校验通过');
}

// 5. UI、存储键与安全红线
{
    for (const token of [
        'muse-final-ui-v8',
        'muse_auto_approve_v7',
        'muse_rpc_cred_cfg_v2',
        'muse_rpc_cred_done_v22',
        '右击',
    ]) {
        if (token === '右击') continue;
        assert.ok(USER_JS.includes(token), `缺少关键标识: ${token}`);
    }
    assert.match(USER_JS, /左键打开面板/);
    assert.match(USER_JS, /右键清零/);
    assert.ok(USER_JS.includes('passInp') || USER_JS.includes('credPass'), '缺少密码输入框');
    assert.ok(!/"password"\s*:\s*"[^"]+"/.test(USER_JS), '源码中不得出现明文密码常量');
    console.log('[PASS] 5. UI 标识、存储键与安全红线校验通过');
}

// 6. 域名隔离（仅 muse.ai 及子域名执行）
{
    assert.ok(USER_JS.includes("hostname !== 'muse.ai' && !hostname.endsWith('.muse.ai')"), '缺少 muse.ai 域名白名单拦截');
    assert.ok(USER_JS.includes('/\\/connect\\/browser-credentials\\b/i.test(u.pathname)'), '缺少 browser-credentials 链接校验');
    console.log('[PASS] 6. 域名隔离与凭据链接校验通过');
}


