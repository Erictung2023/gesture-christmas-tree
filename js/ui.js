/**
 * 界面：加载遮罩、上传按钮、首次引导、保存图片、快捷键、状态条。
 */
import { STATE } from './config.js';
import { handleImageUpload } from './photos.js';
import { saveImage } from './capture.js';
import { isDemoMode } from './demo.js';
import { audio } from './audio.js';

const SEEN_KEY = 'grand-luxury-tree:onboarded';

let statusEl = null;
let debugEl = null;
let onboardingEl = null;

export function initUI() {
    statusEl = document.getElementById('status-info');
    debugEl = document.getElementById('debug-info');
    onboardingEl = document.getElementById('onboarding');

    // 桌面版和移动版共用这个模块，但两边的界面元素不一样。
    // 全部走可选链：元素不存在就跳过绑定，不能因此让整个应用起不来。
    on('file-input', 'change', handleImageUpload);
    on('folder-input', 'change', handleImageUpload);
    on('save-btn', 'click', onSave);
    on('help-btn', 'click', () => {
        audio.sfx('click');
        toggleOnboarding(true);
    });
    on('onboarding-close', 'click', () => {
        audio.sfx('click');
        toggleOnboarding(false);
    });

    initSoundToggles();

    window.addEventListener('keydown', onKeyDown);

    if (!isDemoMode() && !hasSeenOnboarding()) toggleOnboarding(true);
}

/** 绑定一个可选元素的事件：元素不存在就什么都不做。 */
function on(id, event, handler) {
    document.getElementById(id)?.addEventListener(event, handler);
}

/* ---------- 首次引导 ---------- */

function hasSeenOnboarding() {
    // 隐私模式下 localStorage 会直接抛异常，读不到就当没看过，无伤大雅
    try {
        return localStorage.getItem(SEEN_KEY) === '1';
    } catch {
        return false;
    }
}

function toggleOnboarding(show) {
    if (!onboardingEl) return;
    onboardingEl.hidden = !show;

    if (show) return;
    try {
        localStorage.setItem(SEEN_KEY, '1');
    } catch {
        // 存不下就算了，下次再弹一遍也不是什么大问题
    }
}

/* ---------- 音乐 / 音效开关 ---------- */

/**
 * 两个开关分别控制背景音乐和音效。
 *
 * 关掉音乐时是把 musicBus 的音量淡到 0，而不是停掉调度器 ——
 * 调度器停了再开会有一个明显的时间差，重新排一遍当前小节才接得上。
 */
function initSoundToggles() {
    const musicBtn = document.getElementById('music-btn');
    const sfxBtn = document.getElementById('sfx-btn');

    if (musicBtn) {
        musicBtn.addEventListener('click', async () => {
            await audio.init();
            const on = !audio.musicOn;
            audio.setMusicEnabled(on);
            musicBtn.classList.toggle('is-off', !on);
            musicBtn.setAttribute('aria-pressed', String(on));
            if (on) audio.sfx('toggle');
        });
    }

    if (sfxBtn) {
        sfxBtn.addEventListener('click', async () => {
            await audio.init();
            const on = !audio.sfxOn;
            audio.setSfxEnabled(on);
            sfxBtn.classList.toggle('is-off', !on);
            sfxBtn.setAttribute('aria-pressed', String(on));
            if (on) audio.sfx('toggle');
        });
    }
}
/* ---------- 保存图片 ---------- */

async function onSave(e) {
    const btn = e.currentTarget;
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Saving…';

    try {
        const ok = await saveImage();
        btn.textContent = ok ? 'Saved' : 'Failed';
        audio.sfx(ok ? 'save' : 'error');
    } catch (err) {
        console.error('[tree] 保存图片失败', err);
        btn.textContent = 'Failed';
        audio.sfx('error');
    }

    setTimeout(() => {
        btn.textContent = label;
        btn.disabled = false;
    }, 1600);
}

/* ---------- 快捷键 ---------- */

function onKeyDown(e) {
    // 在输入框里打字时不触发快捷键
    if (e.target instanceof HTMLInputElement) return;
    // 放过一切组合键：Cmd/Ctrl+S 是「保存网页」，不该把树炸开；
    // Cmd+H 是 macOS 的隐藏窗口，Ctrl+D 是加书签，都不该被我们截胡。
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    // 演示模式接管了形态切换，按键掺和进来只会打架
    if (isDemoMode()) return;

    if (e.key === 'Escape') {
        toggleOnboarding(false);
        return;
    }

    switch (e.key.toLowerCase()) {
        case 'h':
            // 隐藏全部 UI，方便截图 / 录屏当壁纸
            document.body.classList.toggle('ui-hidden-all');
            break;
        case 'd':
            // 手势调试数值默认藏起来，需要调阈值时按 D 打开
            document.body.classList.toggle('debug-visible');
            break;
        case 't':
            STATE.mode = 'TREE';
            STATE.focusTarget = null;
            break;
        case 's':
            STATE.mode = 'SCATTER';
            STATE.focusTarget = null;
            break;
    }
}

/* ---------- 状态显示 ---------- */

/** 面向用户的一行提示。 */
export function setStatus(text) {
    if (statusEl) statusEl.textContent = text;
}

/** 手势原始数值，只有按过 D 才可见。 */
export function setDebug(text) {
    if (debugEl) debugEl.textContent = text;
}

export function hideLoader() {
    const loader = document.getElementById('loader');
    if (!loader) return;
    loader.style.opacity = '0';
    setTimeout(() => loader.remove(), 800);
}
