/**
 * modules/vision.ts — Vision 视觉模块
 *
 * 通过 callHost 代理到 Host 侧的 Vision 处理。
 * 让 Agent 可以"看到"workspace 内的图片文件。
 */

export interface VisionCallbacks {
    callHost: (method: string, args?: unknown[]) => Promise<unknown>;
}

let _callbacks: VisionCallbacks | null = null;

/**
 * 注入 Host 通信回调（由 sandbox-worker 调用）
 */
export function setVisionCallbacks(callbacks: VisionCallbacks): void {
    _callbacks = callbacks;
}

function buildVisionPayload(methodName: "vision.see" | "vision.sees", args: unknown[]): unknown[] {
    if (!_callbacks) throw new Error("Vision module not initialized");
    const first = args[0];
    const hasOptions = typeof first === "object" && first !== null && !Array.isArray(first);
    const imagePaths = (hasOptions ? args.slice(1) : args) as string[];
    if (imagePaths.length === 0) throw new Error(`${methodName}() 至少需要传入一个图片路径`);
    return hasOptions ? [first, ...imagePaths] : imagePaths;
}

export const visionModule = {
    /**
     * 单图/逐图独立看图：读取一张或多张图片文件，每张图单独调用 Vision LLM（互不可见），
     * 返回与输入路径一一对应的文字描述数组。
     *
     * 支持两种调用形态（运行时按首个参数类型分流）：
     *   - see(...imagePaths)            默认描述
     *   - see({ prompt }, ...imagePaths) 自定义分析视角
     *
     * @param args - 首个参数为 object 时视为 options，其余/全部为图片路径
     */
    see: async (...args: unknown[]): Promise<string[]> => {
        const payload = buildVisionPayload("vision.see", args);
        const result = await _callbacks!.callHost("vision.see", payload);
        return result as string[];
    },

    /**
     * 多图同屏联合看图：把所有图片放入同一个 Vision LLM 请求，自动按顺序标注 [图片1]、[图片2]…，
     * 返回单个综合分析字符串（非数组）。
     *
     * 支持两种调用形态（运行时按首个参数类型分流）：
     *   - sees(...imagePaths)            默认联合描述与关联分析
     *   - sees({ prompt }, ...imagePaths) 自定义跨图分析视角
     *
     * @param args - 首个参数为 object 时视为 options，其余/全部为图片路径
     */
    sees: async (...args: unknown[]): Promise<string> => {
        const payload = buildVisionPayload("vision.sees", args);
        const result = await _callbacks!.callHost("vision.sees", payload);
        return result as string;
    },
};
