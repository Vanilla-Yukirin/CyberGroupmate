/**
 * modules/vision.d.ts — Vision 视觉模块类型定义
 *
 * 提供图片识别能力，让 Agent 可以"看到"图片并理解其内容。
 * 图片路径限定在 workspace/ 目录下。
 *
 * vision: VisionModule — 全局可用
 */

/** vision.see / vision.sees 的可选配置 */
interface VisionSeeOptions {
    /**
     * 自定义分析视角/指令。
     * - 用于 `vision.see` 时：对该 prompt 逐张独立分析每张图片（各图互不可见），保留原始换行格式。
     * - 用于 `vision.sees` 时：在单个多图请求中联合分析所有图片，可在 prompt 中直接用 `[图片1]`、`[图片2]` 等编号指向具体图片，保留原始换行格式。
     */
    prompt?: string;
}

interface VisionModule {
    /**
     * 单图/逐图独立看图：读取一张或多张图片，返回与输入路径一一对应的描述数组（Promise<string[]>）。
     * 传多张图时每张图单独请求、互不可见；需要跨图对比或关联分析时请改用 vision.sees。
     *
     * @param imagePaths - 图片文件路径（支持绝对路径或相对于 workspace/ 的相对路径），可传入多个参数
     * @returns 每张图片的详细文字描述数组（与输入路径一一对应）
     *
     * @example
     * // 查看单张图片
     * const [desc] = await vision.see("screenshots/page.png");
     * console.log(desc);
     *
     * @example
     * // 逐张独立查看多张无关联图片
     * const descriptions = await vision.see("img1.jpg", "img2.png", "data/chart.png");
     * descriptions.forEach((d, i) => console.log(`图片${i + 1}: ${d}`));
     */
    see(...imagePaths: string[]): Promise<string[]>;

    /**
     * 单图/逐图自定义看图：用指定 prompt 逐张独立分析图片（多图互不可见），返回与输入路径一一对应的 Promise<string[]>；
     * 需要跨图对比或关联分析时请改用 vision.sees。
     *
     * @param options - 分析配置（目前支持 prompt 字段）
     * @param imagePaths - 图片文件路径，可传入多个
     * @returns 每张图片按 prompt 独立分析得到的文字数组（与输入路径一一对应）
     *
     * @example
     * // 数图片里的人数
     * const [count] = await vision.see({ prompt: "数一下图里有多少人，只回答数字" }, "photo.jpg");
     *
     * @example
     * // 提取图片里的代码（保留原格式）
     * const [code] = await vision.see({ prompt: "完整提取图片中的代码，保持原格式" }, "screenshot.png");
     *
     * @example
     * // 用同一 prompt 逐张独立分析多张图片
     * const results = await vision.see({ prompt: "描述配色方案" }, "design1.png", "design2.png");
     */
    see(options: VisionSeeOptions, ...imagePaths: string[]): Promise<string[]>;

    /**
     * 多图同屏联合看图：把所有图片放入同一个 Vision 请求联合分析（自动按顺序标注 [图片1]、[图片2]…），
     * 返回单个 Promise<string>（非数组，勿用 const [x] 解构）。适合跨图对比、连续截图拼接、多帧动作等图片间有交互或关联的场景。
     *
     * @param imagePaths - 图片文件路径（支持绝对路径或相对于 workspace/ 的相对路径），按输入顺序依次编号为 [图片1]、[图片2]…
     * @returns 联合分析结果的单个字符串（非数组）
     *
     * @example
     * // 默认多图联合分析（自动说明各图内容及关联/异同）
     * const summary = await vision.sees("tmp/page1.png", "tmp/page2.png");
     * console.log(summary);
     *
     * @example
     * // 同屏对比两张角色图（自定义 prompt 直接引用 [图片1]、[图片2]）
     * const report = await vision.sees(
     *   { prompt: "对比 [图片1]（待查图）与 [图片2]（候选立绘）是否为同一角色，逐项列出一致与不一致的可见特征" },
     *   "tmp/target.png",
     *   "tmp/candidate.jpg",
     * );
     * console.log(report);
     */
    sees(...imagePaths: string[]): Promise<string>;

    /**
     * 多图同屏自定义看图：在同一个 Vision 请求中按 prompt 联合分析所有图片（自动标注 [图片1]、[图片2]…，prompt 中可直接按编号指向），
     * 返回单个 Promise<string>（非数组，勿用 const [x] 解构）。
     *
     * @param options - 分析配置（prompt 中可直接用 [图片1]、[图片2] 等编号指向对应图片）
     * @param imagePaths - 图片文件路径，按输入顺序依次编号为 [图片1]、[图片2]…
     * @returns 联合分析结果的单个字符串（非数组）
     *
     * @example
     * // 结合连续多帧分析 GIF/视频动作
     * const action = await vision.sees(
     *   { prompt: "结合 [图片1]~[图片4] 连续帧，描述角色动作变化" },
     *   ...framePaths,
     * );
     * console.log(action);
     */
    sees(options: VisionSeeOptions, ...imagePaths: string[]): Promise<string>;
}

declare const vision: VisionModule;
