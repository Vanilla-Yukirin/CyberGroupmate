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

function buildSeeGifPayload(args: unknown[]): unknown[] {
    if (!_callbacks) throw new Error("Vision module not initialized");
    if (args.length === 0) throw new Error("vision.see_gif() 至少需要传入一个动图路径");

    let imagePath: unknown;
    let opts: { prompt?: unknown; frames?: unknown } = {};
    const first = args[0];
    if (typeof first === "object" && first !== null && !Array.isArray(first)) {
        opts = first as { prompt?: unknown; frames?: unknown };
        imagePath = args[1];
    } else {
        imagePath = first;
        const second = args[1];
        if (typeof second === "object" && second !== null && !Array.isArray(second)) {
            opts = second as { prompt?: unknown; frames?: unknown };
        } else {
            opts = {
                ...(second !== undefined ? { prompt: second } : {}),
                ...(args[2] !== undefined ? { frames: args[2] } : {}),
            };
        }
    }

    if (typeof imagePath !== "string" || !imagePath.trim()) {
        throw new Error("vision.see_gif() 必须传入有效的图片路径字符串");
    }
    if (opts.frames !== undefined) {
        if (typeof opts.frames !== "number" || !Number.isInteger(opts.frames) || opts.frames < 1 || opts.frames > 16) {
            throw new Error("vision.see_gif() frames 参数必须是 1~16 的整数");
        }
    }
    return [opts, imagePath];
}

async function runSeeGif(...args: unknown[]): Promise<string> {
    const payload = buildSeeGifPayload(args);
    const result = await _callbacks!.callHost("vision.see_gif", payload);
    return result as string;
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

    /**
     * 动图抽帧联合看图：对 GIF 或动态 WebP 自动抽取关键帧（默认 5 帧：首帧 + 中间平均 3 帧 + 末帧），
     * 展开为带帧序锚点的多图送入单次 Vision LLM 请求进行分析或回答提问。
     */
    see_gif: runSeeGif,

    /** see_gif 的 camelCase 兼容别名 */
    seeGif: runSeeGif,
};
