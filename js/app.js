/**
 * 应用启动与主循环 —— 桌面版和移动版共用这一份。
 *
 * 两个入口（main.js / mobile.js）只负责声明自己要走哪条路，
 * 具体怎么搭场景、怎么跑循环、怎么在形态变化时放音效，都在这里，
 * 这样后续加功能不会出现「桌面改了移动忘了改」的情况。
 */
import { CONFIG, STATE, applyQuality } from './config.js';
import { initScene, composer, controls, mainGroup, clock, fitCamera } from './scene.js';
import { createTree, createDust, updateStar } from './tree.js';
import { createSnow, updateSnow } from './snow.js';
import { initPhotos, loadInitialPhotos } from './photos.js';
import { updateParticles } from './particle.js';
import { initGestures } from './gestures.js';
import { initUI, hideLoader, setStatus } from './ui.js';
import { initDemo, isDemoMode, updateDemo } from './demo.js';
import { particleSystem } from './particle.js';
import { audio } from './audio.js';

/** 上一次的形态，用来判断有没有发生变化。 */
let lastMode = STATE.mode;

/**
 * @param {object} [options]
 * @param {boolean} [options.autoGestures=true] 是否启动时自动请求摄像头
 * @param {(ctx:object)=>void} [options.onReady] 场景就绪后的回调
 */
export function startApp(options = {}) {
    const {
        autoGestures = true,
        onReady = null,
    } = options;

    const tier = applyQuality();
    console.info(
        `[tree] 画质档位：${tier}（装饰物 ${CONFIG.particles.count} / 金尘 ${CONFIG.particles.dustCount} / 雪花 ${CONFIG.particles.snowCount}）` +
        ' · 可用 ?quality=high|medium|low 强制指定'
    );

    // 要在 initUI 之前确定，否则首次引导会盖在演示画面上
    initDemo(pickRandomPhoto);

    initScene();
    createTree();
    createDust();
    createSnow();
    initPhotos();
    initUI();

    // 关键：先让画面动起来再做别的。
    // 旧版本要 await 完 MediaPipe 才调 animate()，模型下载失败就是一片永久黑屏。
    animate();
    hideLoader();

    // 竖屏时重新取景：竖着的画面比横着窄，相机得往后拉一点，
    // 否则树的两侧会被裁掉。
    fitCamera();

    loadInitialPhotos();

    // 音频必须在用户手势里启动（浏览器自动播放策略）。
    // 不能只挂在「开始」按钮上 —— 看过引导的老用户那个按钮不会再出现，
    // 那样就永远没有机会初始化了。所以监听第一次任意交互。
    armAudioOnFirstGesture();

    if (onReady) onReady({ tier });

    // 调试钩子：方便在控制台里看当前形态、画质、音频状态。
    // 挂到 window 上对页面性能没有影响，也不会干扰正常运行。
    window.__tree = { STATE, CONFIG, audio };

    if (!autoGestures || isDemoMode()) return;

    setStatus('正在加载手势模型…');
    initGestures().then((ok) => {
        if (ok) return;
        console.info('[tree] 手势不可用，可用鼠标拖拽旋转、滚轮缩放，T / S 切换形态');
    });
}

/** 随机挑一张照片作为 FOCUS 目标。 */
export function pickRandomPhoto() {
    const photos = particleSystem.filter((p) => p.type === 'PHOTO');
    return photos.length ? photos[Math.floor(Math.random() * photos.length)].mesh : null;
}

/**
 * 第一次交互时初始化音频上下文并开始放背景音乐。
 *
 * 自动播放策略要求 AudioContext 在用户手势里创建/恢复，
 * 所以这里等到第一次 pointerdown / keydown / touchstart 才动手。
 */
function armAudioOnFirstGesture() {
    const events = ['pointerdown', 'keydown', 'touchstart'];
    const onGesture = async () => {
        events.forEach((e) => window.removeEventListener(e, onGesture));
        const ok = await audio.init();
        if (!ok) return;
        audio.setMode(STATE.mode);
        audio.startMusic();
    };
    events.forEach((e) => window.addEventListener(e, onGesture, { once: true }));
}

function animate() {
    requestAnimationFrame(animate);

    const dt = Math.min(clock.getDelta(), 0.1); // 切回标签页时 dt 会很大，钳一下防止粒子瞬移

    updateDemo(dt, pickRandomPhoto);
    updateRotation(dt);

    // 必须在 updateParticles 之前刷新：FOCUS 模式要把世界坐标换算回 mainGroup
    // 的局部坐标，而 matrixWorld 默认要等到 render() 才更新 —— 那样用的就是上一帧
    // 的朝向，被选中的照片在树旋转时会跟着飘而不是钉在镜头前。
    mainGroup.updateMatrixWorld(true);

    updateParticles(dt, STATE.mode, STATE.focusTarget);
    updateSnow(dt);
    updateStar();

    checkModeChange();

    controls.update();
    composer.render();
}

/**
 * 形态变化时放对应音效。
 *
 * 放在渲染循环里而不是散落在各个调用点，是因为形态有四个入口会改它
 * （快捷键、手势、演示模式、外部 API），逐个挂钩迟早会漏掉一个。
 * 这里统一对比上一帧的 STATE.mode，一处覆盖所有路径。
 */
function checkModeChange() {
    if (STATE.mode === lastMode) return;
    lastMode = STATE.mode;

    audio.setMode(STATE.mode);
    if (STATE.mode === 'TREE') audio.sfx('assemble');
    else if (STATE.mode === 'SCATTER') audio.sfx('burst');
    else if (STATE.mode === 'FOCUS') audio.sfx('focus');
}

/** 手势散开时由手的位置驱动旋转，否则缓慢自转。 */
function updateRotation(dt) {
    if (STATE.mode === 'SCATTER' && STATE.hand.detected) {
        const targetY = STATE.hand.x * Math.PI * 0.9;
        const targetX = STATE.hand.y * Math.PI * 0.25;
        STATE.rotation.y += (targetY - STATE.rotation.y) * 3.0 * dt;
        STATE.rotation.x += (targetX - STATE.rotation.x) * 3.0 * dt;
    } else if (!STATE.userControllingCamera) {
        const spin = STATE.mode === 'TREE' ? 0.3 : 0.1;
        STATE.rotation.y += spin * dt;
        if (STATE.mode === 'TREE') {
            STATE.rotation.x += (0 - STATE.rotation.x) * 2.0 * dt;
        }
    }

    mainGroup.rotation.y = STATE.rotation.y;
    mainGroup.rotation.x = STATE.rotation.x;
}
