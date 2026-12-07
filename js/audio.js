/**
 * 音频引擎：背景音乐 + 音效，全部用 Web Audio API 现场合成。
 *
 * 为什么不用 mp3 文件：
 *  - 音频文件要额外下载，弱网下会拖累首屏，而且体积比代码大得多；
 *  - 外部音频托管在境外 CDN 上，国内基本打不开（这个项目的依赖已经全部本地化，
 *    音频如果走外链就等于前功尽弃）；
 *  - 合成可以随形态实时变化：聚成树时是暖调音乐盒，散开时变成闪烁的星尘，
 *    看照片时收成一小段独奏，比一首固定的循环曲有意思得多。
 *
 * 浏览器的自动播放策略要求 AudioContext 必须在用户手势里创建 / 恢复，
 * 所以 init() 要由「开始」按钮之类的点击触发。
 */

// ---------------------------------------------------------------- 音阶与曲目

const BPM = 82;
const BEAT = 60 / BPM;
const BAR = BEAT * 4;

/** G 大调半音偏移（相对 G4=67）。 */
const G_MAJOR = [0, 2, 4, 5, 7, 9, 11];

// 四小节循环的和声：G - D - Em - C
const PROGRESSION = [
    { root: 67, tones: [67, 71, 74] },        // G   G B D
    { root: 62, tones: [62, 66, 69] },        // D   D F# A
    { root: 64, tones: [64, 67, 71] },        // Em  E G B
    { root: 60, tones: [60, 64, 67] },        // C   C E G
];

// 每个和声小节上方的旋律轮廓（相对半音，负数表示低八度）。
// 写死而不是随机：随机会跑调，写死才有「歌」的感觉，四小节一循环刚好接得上。
const CONTOURS = [
    // 1 暖调：级进为主，落在主音上
    [[0, 2, 4, 2, 0, 2, 4, 7], [7, 9, 11, 9, 7, 9, 11, 14], [9, 11, 12, 11, 9, 11, 12, 14], [5, 7, 9, 7, 5, 7, 9, 12]],
    // 2 起伏：先上后下，情绪更外放
    [[0, 4, 7, 4, 2, 4, 7, 9], [7, 11, 14, 11, 9, 11, 14, 12], [9, 12, 16, 12, 11, 9, 7, 9], [5, 9, 12, 9, 7, 4, 5, 0]],
    // 3 收束：慢慢落回根音
    [[7, 4, 2, 4, 7, 9, 7, 4], [11, 9, 7, 9, 11, 14, 11, 7], [12, 9, 7, 9, 11, 9, 7, 4], [9, 7, 5, 7, 9, 12, 7, 5]],
    // 4 高音区：颗粒感更强，适合散开状态
    [[12, 14, 16, 14, 12, 14, 16, 19], [14, 16, 19, 16, 14, 16, 19, 21], [16, 19, 21, 19, 16, 19, 21, 23], [12, 16, 19, 16, 12, 9, 12, 5]],
];

function midiToFreq(m) {
    return 440 * Math.pow(2, (m - 69) / 12);
}

// ---------------------------------------------------------------- 引擎主体

class AudioEngine {
    constructor() {
        this.ctx = null;
        this.ready = false;
        this.musicOn = true;
        this.sfxOn = true;
        this.mode = 'TREE';
        this.intensity = 0;      // 0~1，来自手势张开程度，用来调制音效亮度
        this._timer = null;
        this._nextNoteTime = 0;
        this._bar = 0;
        this._contour = 0;
        this._suspended = false;
    }

    /** 必须在用户手势里调用。返回是否成功。 */
    async init() {
        if (this.ready) {
            if (this.ctx.state === 'suspended') await this.ctx.resume();
            return true;
        }

        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) {
            console.warn('[audio] 当前浏览器不支持 Web Audio，音频功能关闭');
            return false;
        }

        try {
            this.ctx = new Ctx({ latencyHint: 'interactive' });
        } catch (err) {
            console.warn('[audio] AudioContext 创建失败', err);
            return false;
        }

        this._buildGraph();
        this.ready = true;

        // Safari / Chrome 在后台标签页会挂起音频上下文，切回来时恢复
        document.addEventListener('visibilitychange', () => {
            if (!this.ctx) return;
            if (document.hidden) {
                this._suspended = true;
            } else if (this._suspended) {
                this._suspended = false;
                this.ctx.resume();
            }
        });

        return true;
    }

    _buildGraph() {
        const ctx = this.ctx;

        // 主输出：总音量 -> 压缩器 -> 扬声器
        this.master = ctx.createGain();
        this.master.gain.value = 0.9;

        this.comp = ctx.createDynamicsCompressor();
        this.comp.threshold.value = -18;
        this.comp.ratio.value = 4;
        this.comp.attack.value = 0.005;
        this.comp.release.value = 0.25;

        this.master.connect(this.comp);
        this.comp.connect(ctx.destination);

        // 音乐总线与音效总线分开：音乐要一直垫着，音效要能瞬间盖过它
        this.musicBus = ctx.createGain();
        this.musicBus.gain.value = 0.0;      // 淡入用
        this.musicBus.connect(this.master);

        this.sfxBus = ctx.createGain();
        this.sfxBus.gain.value = 0.85;
        this.sfxBus.connect(this.master);

        // 程序化混响：噪声按指数衰减当脉冲响应，比下载一个 IR 文件省事得多
        this.reverb = ctx.createConvolver();
        this.reverb.buffer = this._makeImpulse(2.4, 2.6);
        this.reverbGain = ctx.createGain();
        this.reverbGain.gain.value = 0.34;
        this.reverb.connect(this.reverbGain);
        this.reverbGain.connect(this.master);

        this.noiseBuffer = this._makeNoise(2);
    }

    _makeImpulse(seconds, decay) {
        const ctx = this.ctx;
        const rate = ctx.sampleRate;
        const len = Math.floor(rate * seconds);
        const buf = ctx.createBuffer(2, len, rate);
        for (let ch = 0; ch < 2; ch++) {
            const data = buf.getChannelData(ch);
            for (let i = 0; i < len; i++) {
                const t = i / len;
                // 前 10ms 留一点空白，模拟真实空间里声音不是瞬间到达
                const gate = i < rate * 0.01 ? i / (rate * 0.01) : 1;
                data[i] = (Math.random() * 2 - 1) * Math.pow(1 - t, decay) * gate;
            }
        }
        return buf;
    }

    _makeNoise(seconds) {
        const ctx = this.ctx;
        const len = Math.floor(ctx.sampleRate * seconds);
        const buf = ctx.createBuffer(1, len, ctx.sampleRate);
        const data = buf.getChannelData(0);
        for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
        return buf;
    }

    // ------------------------------------------------------------ 音乐调度

    startMusic() {
        if (!this.ready || !this.musicOn) return;
        if (this._timer) return;

        this._nextNoteTime = this.ctx.currentTime + 0.1;
        this._timer = setInterval(() => this._schedule(), 60);
        this._fadeMusicTo(0.5, 1.5);
        console.info('[audio] 背景音乐已启动');
    }

    stopMusic() {
        if (this._timer) {
            clearInterval(this._timer);
            this._timer = null;
        }
        this._fadeMusicTo(0, 0.8);
    }

    _fadeMusicTo(target, seconds) {
        if (!this.ready) return;
        const now = this.ctx.currentTime;
        this.musicBus.gain.cancelScheduledValues(now);
        this.musicBus.gain.setValueAtTime(this.musicBus.gain.value, now);
        this.musicBus.gain.linearRampToValueAtTime(target, now + seconds);
    }

    /**
     * 提前 0.4 秒排音符。
     * 不能用 setTimeout 直接发声 —— 那样每帧都会被主线程的抖动带偏，
     * 听感上节奏忽快忽慢。标准做法是「看表排程」：定时器只负责提前排，
     * 真正的发声时刻交给 AudioContext 的采样时钟。
     */
    _schedule() {
        const ctx = this.ctx;
        while (this._nextNoteTime < ctx.currentTime + 0.4) {
            this._scheduleBar(this._nextNoteTime);
            this._nextNoteTime += BAR;
            this._bar++;
        }
    }

    _scheduleBar(time) {
        const chord = PROGRESSION[this._bar % PROGRESSION.length];
        const variants = CONTOURS[this._contour % CONTOURS.length];
        const contour = variants[this._bar % 4];

        // 低音：根音长音
        this._bass(chord.root - 24, time, BAR * 0.96);

        // 铺底：和弦三音，缓慢起音
        this._pad(chord.tones, time, BAR);

        // 旋律：八分音符音乐盒
        const step = BAR / 8;
        const modeShift = this.mode === 'SCATTER' ? 12 : this.mode === 'FOCUS' ? 0 : 0;
        for (let i = 0; i < 8; i++) {
            const deg = contour[i];
            const midi = chord.root + deg + 12 + modeShift;
            // 散开模式下偶尔跳过一些音，节奏更稀疏、更飘
            if (this.mode === 'SCATTER' && i % 2 === 1 && (this._bar + i) % 3 !== 0) continue;
            const vel = this.mode === 'FOCUS' ? 0.22 : 0.3;
            this._musicBox(midi, time + i * step, vel, step * 1.8);
        }

        // 闪烁的高音随机点缀，密度随形态变化
        const sparkleChance = this.mode === 'SCATTER' ? 0.55 : this.mode === 'FOCUS' ? 0.12 : 0.28;
        if (Math.random() < sparkleChance) {
            const notes = [0, 2, 4, 5, 7, 9, 11, 12, 14, 16];
            const m = chord.root + 24 + notes[Math.floor(Math.random() * notes.length)];
            this._bell(m, time + Math.random() * BAR * 0.8, 0.06, 2.2);
        }

        // 每 4 小节换一个旋律轮廓，8 小节后回到主轮廓
        if (this._bar % 4 === 0) {
            this._contour = (this._contour + 1) % CONTOURS.length;
        }
    }

    // ------------------------------------------------------------ 音色

    /** 音乐盒：基频 + 一点泛音，快起音长衰减。 */
    _musicBox(midi, time, velocity, decay) {
        const ctx = this.ctx;
        const freq = midiToFreq(midi);

        const osc = ctx.createOscillator();
        osc.type = 'triangle';
        osc.frequency.value = freq;

        const osc2 = ctx.createOscillator();
        osc2.type = 'sine';
        osc2.frequency.value = freq * 2.005;   // 略微失谐，做出金属感

        const gain = ctx.createGain();
        gain.gain.setValueAtTime(0, time);
        gain.gain.linearRampToValueAtTime(velocity, time + 0.008);
        gain.gain.exponentialRampToValueAtTime(0.0001, time + decay);

        const gain2 = ctx.createGain();
        gain2.gain.value = 0.25;

        const lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.value = 4200;

        osc.connect(gain);
        osc2.connect(gain2);
        gain2.connect(gain);
        gain.connect(lp);
        lp.connect(this.musicBus);
        lp.connect(this.reverb);

        osc.start(time);
        osc2.start(time);
        osc.stop(time + decay + 0.05);
        osc2.stop(time + decay + 0.05);
    }

    /** 铜铃：非谐分音堆叠，尾音长。 */
    _bell(midi, time, velocity, decay, bus) {
        const ctx = this.ctx;
        const freq = midiToFreq(midi);
        const partials = [
            [1.0, 1.0],
            [2.76, 0.45],
            [5.40, 0.22],
            [8.93, 0.12],
        ];

        const out = ctx.createGain();
        out.gain.value = 1;
        out.connect(bus || this.musicBus);

        // 混响送出：音乐给满，音效只给一点，免得提示音糊成一片
        const send = ctx.createGain();
        send.gain.value = bus ? 0.4 : 1.0;
        out.connect(send);
        send.connect(this.reverb);

        for (const [ratio, amp] of partials) {
            const osc = ctx.createOscillator();
            osc.type = 'sine';
            osc.frequency.value = freq * ratio;
            const g = ctx.createGain();
            g.gain.setValueAtTime(0, time);
            g.gain.linearRampToValueAtTime(velocity * amp, time + 0.004);
            g.gain.exponentialRampToValueAtTime(0.0001, time + decay * (1 / Math.sqrt(ratio)));
            osc.connect(g);
            g.connect(out);
            osc.start(time);
            osc.stop(time + decay + 0.1);
        }
    }

    /** 铺底和弦：慢起慢落。 */
    _pad(midis, time, duration) {
        const ctx = this.ctx;
        const g = ctx.createGain();
        g.gain.setValueAtTime(0, time);
        g.gain.linearRampToValueAtTime(0.055, time + duration * 0.35);
        g.gain.linearRampToValueAtTime(0.0001, time + duration * 1.05);

        const lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.value = 900;

        for (const m of midis) {
            const osc = ctx.createOscillator();
            osc.type = 'triangle';
            osc.frequency.value = midiToFreq(m);
            osc.detune.value = (Math.random() - 0.5) * 8;
            osc.connect(lp);
            osc.start(time);
            osc.stop(time + duration * 1.1);
        }
        lp.connect(g);
        g.connect(this.musicBus);
        g.connect(this.reverb);
    }

    /** 低音：正弦 + 轻微饱和。 */
    _bass(midi, time, duration) {
        const ctx = this.ctx;
        const osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.value = midiToFreq(midi);

        const shaper = ctx.createWaveShaper();
        const curve = new Float32Array(1024);
        for (let i = 0; i < 1024; i++) {
            const x = (i / 1023) * 2 - 1;
            curve[i] = Math.tanh(x * 1.8);
        }
        shaper.curve = curve;

        const g = ctx.createGain();
        g.gain.setValueAtTime(0, time);
        g.gain.linearRampToValueAtTime(0.16, time + 0.06);
        g.gain.setValueAtTime(0.16, time + duration * 0.7);
        g.gain.linearRampToValueAtTime(0.0001, time + duration);

        osc.connect(shaper);
        shaper.connect(g);
        g.connect(this.musicBus);
        osc.start(time);
        osc.stop(time + duration + 0.05);
    }

    // ------------------------------------------------------------ 音效

    /**
     * 播放一个音效。
     * @param {string} name 音效名
     */
    sfx(name) {
        if (!this.ready || !this.sfxOn) return;
        const t = this.ctx.currentTime;

        switch (name) {
            case 'click':
                this._blip(t, 1200, 0.05, 0.16, 'sine');
                break;

            case 'toggle':
                this._blip(t, 660, 0.09, 0.14, 'triangle');
                this._blip(t + 0.06, 990, 0.12, 0.12, 'triangle');
                break;

            case 'assemble': {
                // 聚成树：四音上行
                const notes = [60, 64, 67, 72];
                notes.forEach((n, i) => this._bell(n + 12, t + i * 0.085, 0.26, 1.6, this.sfxBus));
                break;
            }

            case 'burst': {
                // 散开：噪声扫频 + 低频下滑
                this._noiseSweep(t, 0.7, 2600, 180, 0.3);
                const osc = this.ctx.createOscillator();
                osc.type = 'sine';
                const g = this.ctx.createGain();
                osc.frequency.setValueAtTime(700, t);
                osc.frequency.exponentialRampToValueAtTime(90, t + 0.6);
                g.gain.setValueAtTime(0.22, t);
                g.gain.exponentialRampToValueAtTime(0.0001, t + 0.65);
                osc.connect(g);
                g.connect(this.sfxBus);
                osc.start(t);
                osc.stop(t + 0.7);
                break;
            }

            case 'focus': {
                // 看照片：轻微快门声 + 一声暖铃
                this._noiseSweep(t, 0.06, 4000, 2000, 0.16);
                this._bell(79, t + 0.05, 0.22, 2.0, this.sfxBus);
                break;
            }

            case 'twinkle':
                this._bell(84 + Math.floor(Math.random() * 5), t, 0.14, 2.4, this.sfxBus);
                break;

            case 'photo':
                this._blip(t, 520, 0.1, 0.13, 'sine');
                this._blip(t + 0.05, 780, 0.14, 0.11, 'sine');
                break;

            case 'save':
                this._bell(72, t, 0.2, 1.4, this.sfxBus);
                this._bell(79, t + 0.13, 0.2, 1.6, this.sfxBus);
                break;

            case 'error':
                this._blip(t, 220, 0.16, 0.14, 'sawtooth');
                break;

            default:
                break;
        }
    }

    _blip(time, freq, duration, velocity, type) {
        const ctx = this.ctx;
        const osc = ctx.createOscillator();
        osc.type = type;
        osc.frequency.value = freq;

        const g = ctx.createGain();
        g.gain.setValueAtTime(0, time);
        g.gain.linearRampToValueAtTime(velocity, time + 0.006);
        g.gain.exponentialRampToValueAtTime(0.0001, time + duration);

        osc.connect(g);
        g.connect(this.sfxBus);
        osc.start(time);
        osc.stop(time + duration + 0.02);
    }

    _noiseSweep(time, duration, fromFreq, toFreq, velocity) {
        const ctx = this.ctx;
        const src = ctx.createBufferSource();
        src.buffer = this.noiseBuffer;

        const bp = ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.Q.value = 1.2;
        bp.frequency.setValueAtTime(fromFreq, time);
        bp.frequency.exponentialRampToValueAtTime(Math.max(toFreq, 40), time + duration);

        const g = ctx.createGain();
        g.gain.setValueAtTime(velocity, time);
        g.gain.exponentialRampToValueAtTime(0.0001, time + duration);

        src.connect(bp);
        bp.connect(g);
        g.connect(this.sfxBus);
        src.start(time);
        src.stop(time + duration + 0.02);
    }

    // ------------------------------------------------------------ 开关

    setMusicEnabled(on) {
        this.musicOn = on;
        if (!this.ready) return;
        if (on) {
            this.startMusic();
        } else {
            this.stopMusic();
        }
    }

    setSfxEnabled(on) {
        this.sfxOn = on;
        if (this.ready) {
            this.sfxBus.gain.setTargetAtTime(on ? 0.85 : 0, this.ctx.currentTime, 0.05);
        }
    }

    /** 树的形态变了，音乐也跟着变。 */
    setMode(mode) {
        this.mode = mode;
    }

    /**
     * 手势张开程度（0~1）。散开状态下用来调制音效的明亮度，
     * 手张得越大，尾音越亮。
     */
    setIntensity(v) {
        this.intensity = Math.max(0, Math.min(1, v));
    }

    /** 手机端触感反馈（不支持时静默忽略）。 */
    haptic(pattern) {
        try {
            navigator.vibrate?.(pattern);
        } catch { /* 忽略 */ }
    }
}

export const audio = new AudioEngine();
