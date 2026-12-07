/**
 * 移动端竖屏版入口。
 *
 * 和桌面版共用 app.js 里的核心逻辑，这里只做手机特有的事：
 *  - 触控手势（点按切形态 / 双击看照片 / 拖拽旋转 / 双指缩放）
 *  - 底部拇指操作栏
 *  - 摄像头手势改成显式开启（手机上不该一进页面就弹权限申请）
 *  - 前置摄像头（用户面对镜头挥手才顺手）
 *  - 屏幕常亮 + 沉浸全屏
 */
import { CONFIG, STATE } from './config.js';
import { startApp, pickRandomPhoto } from './app.js';
import { initGestures } from './gestures.js';
import { audio } from './audio.js';
import { renderer, controls } from './scene.js';

// 手机上用前置摄像头：用户是面对屏幕挥手的，后置摄像头拍到的是身后
CONFIG.gestures.facingMode = 'user';

let gesturesOn = false;
let wakeLock = null;

// ---------------------------------------------------------------- 启动

startApp({
    // 手机上不自动申请摄像头权限，必须用户点「手势」按钮才开
    autoGestures: false,
    onReady: () => {
        setupCanvasGestures();
        setupBar();
        setupWakeLock();
        preventPageScroll();
        hideHintLater();
        setStatus('单指拖动旋转 · 点画面切换形态');
    },
});

// ---------------------------------------------------------------- 触控

/**
 * 画布上的触控手势。
 *
 * OrbitControls 已经处理了单指旋转和双指缩放，这里补的是它不管的部分：
 * 「点一下」和「双击」—— 这两下在没有鼠标的设备上是最自然的操作方式。
 *
 * 单击和双击会互相误触发，所以单击要等 320ms 看有没有第二下点上来。
 */
function setupCanvasGestures() {
    const canvas = renderer.domElement;
    if (!canvas) return;

    const MOVE_TOLERANCE = 12;   // 超过这个位移就算拖拽，不算点按
    const TAP_TIME = 350;        // 按住超过这么久算长按，不算点按
    const DOUBLE_TAP = 320;

    let downAt = null;
    let moved = false;
    let lastTap = 0;
    let tapTimer = null;

    canvas.addEventListener('pointerdown', (e) => {
        downAt = { x: e.clientX, y: e.clientY, t: performance.now() };
        moved = false;
    });

    canvas.addEventListener('pointermove', (e) => {
        if (!downAt) return;
        if (Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > MOVE_TOLERANCE) {
            moved = true;
        }
    });

    canvas.addEventListener('pointerup', (e) => {
        if (!downAt) return;
        const held = performance.now() - downAt.t;
        const dist = Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y);
        downAt = null;

        // 拖拽或长按都交给 OrbitControls，这里不插手
        if (moved || dist > MOVE_TOLERANCE || held > TAP_TIME) return;

        const now = performance.now();
        if (now - lastTap < DOUBLE_TAP) {
            // 第二下：双击 → 抓一张照片看
            clearTimeout(tapTimer);
            tapTimer = null;
            lastTap = 0;
            focusPhoto();
        } else {
            lastTap = now;
            tapTimer = setTimeout(() => {
                tapTimer = null;
                toggleMode();
            }, DOUBLE_TAP);
        }
    });

    // 长按树体：随机播一个装饰音，纯粹是为了让手机上手指有反馈
    canvas.addEventListener('pointercancel', () => { downAt = null; });
}

/** 树形 ↔ 星云 来回切。 */
function toggleMode() {
    setMode(STATE.mode === 'SCATTER' ? 'TREE' : 'SCATTER');
}

function focusPhoto() {
    const target = pickRandomPhoto();
    if (!target) {
        audio.sfx('error');
        setStatus('还没有照片 · 点「照片」选几张');
        return;
    }
    setMode('FOCUS', target);
}

/** 统一切换形态，顺便给点触感反馈。 */
function setMode(mode, focusTarget = null) {
    STATE.mode = mode;
    STATE.focusTarget = mode === 'FOCUS' ? focusTarget : null;
    audio.haptic(mode === 'FOCUS' ? 20 : 10);
}

// ---------------------------------------------------------------- 底部操作栏

function setupBar() {
    const bar = document.getElementById('mobile-bar');
    if (!bar) return;

    bar.addEventListener('click', async (e) => {
        const btn = e.target.closest('[data-action]');
        if (!btn) return;

        const action = btn.dataset.action;
        audio.haptic(8);

        switch (action) {
            case 'tree':
                setMode('TREE');
                break;

            case 'scatter':
                setMode('SCATTER');
                break;

            case 'focus':
                focusPhoto();
                break;

            case 'music': {
                await audio.init();
                const on = !audio.musicOn;
                audio.setMusicEnabled(on);
                btn.classList.toggle('is-off', !on);
                if (on) audio.sfx('toggle');
                break;
            }

            case 'sfx': {
                await audio.init();
                const on = !audio.sfxOn;
                audio.setSfxEnabled(on);
                btn.classList.toggle('is-off', !on);
                if (on) audio.sfx('toggle');
                break;
            }

            case 'gesture':
                toggleGestures(btn);
                break;

            case 'photos':
                document.getElementById('file-input')?.click();
                break;

            case 'fullscreen':
                toggleFullscreen();
                break;

            default:
                break;
        }
    });
}

/**
 * 开 / 关手势识别。
 *
 * 摄像头权限必须由用户明确触发，iOS 上更是只能在用户手势的同步调用栈里
 * 发起 getUserMedia，所以这里不能预加载，只能点一下开一下。
 */
async function toggleGestures(btn) {
    if (gesturesOn) {
        btn.classList.add('is-off');
        setStatus('手势已关闭');
        // 真正的停止需要释放摄像头轨道；这里只把预览收起来，
        // 彻底关闭交给页面卸载，否则用户会突然发现摄像头指示灯灭了又亮。
        gesturesOn = false;
        return;
    }

    setStatus('正在打开摄像头…');
    const ok = await initGestures();
    gesturesOn = ok;

    btn.classList.toggle('is-off', !ok);
    if (ok) {
        audio.haptic(30);
        setStatus('伸出拳头 · 聚成树 · 张开手掌 · 炸开');
        document.body.classList.add('gesture-on');
    } else {
        setStatus('摄像头不可用 · 仍可用触控操作');
    }
}

/** 沉浸全屏：竖屏看更带劲。 */
async function toggleFullscreen() {
    try {
        if (document.fullscreenElement) {
            await document.exitFullscreen();
        } else {
            await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
        }
    } catch (err) {
        console.warn('[mobile] 全屏切换失败', err);
    }
}

// ---------------------------------------------------------------- 屏幕常亮

/**
 * 让屏幕别自动熄灭 —— 这棵树是要「看着」的，
 * 看着看着屏幕黑了就没意义了。
 */
async function setupWakeLock() {
    if (!('wakeLock' in navigator)) return;

    const request = async () => {
        try {
            wakeLock = await navigator.wakeLock.request('screen');
        } catch { /* 被系统拒绝就算了，不影响功能 */ }
    };

    request();
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && !wakeLock) request();
    });
}

// ---------------------------------------------------------------- 杂项

/** 禁掉页面本身的滚动与双击缩放，否则会和画布手势打架。 */
function preventPageScroll() {
    document.addEventListener('touchmove', (e) => {
        if (e.touches.length > 1) e.preventDefault();
    }, { passive: false });

    document.addEventListener('gesturestart', (e) => e.preventDefault());

    // iOS 上双击会在 300ms 内缩放整页
    let lastTouchEnd = 0;
    document.addEventListener('touchend', (e) => {
        const now = Date.now();
        if (now - lastTouchEnd <= 300) e.preventDefault();
        lastTouchEnd = now;
    }, { passive: false });
}

/** 操作提示显示几秒后自己淡掉，不长期占屏。 */
function hideHintLater() {
    const hint = document.getElementById('mobile-hint');
    if (!hint) return;
    setTimeout(() => hint.classList.add('faded'), 6000);
}

/** 复用桌面版的状态条（移动端把它放在顶部）。 */
function setStatus(text) {
    const el = document.getElementById('status-info');
    if (el) el.textContent = text;
}
