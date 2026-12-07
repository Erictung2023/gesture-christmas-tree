/**
 * 桌面版入口。
 *
 * 真正的启动逻辑在 app.js —— 移动版（mobile.js）共用同一份，
 * 这里只负责声明「这是桌面端，要自动开摄像头手势」。
 */
import { startApp } from './app.js';

startApp({ autoGestures: true });
