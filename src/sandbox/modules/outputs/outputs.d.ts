/**
 * outputs.d.ts — 本次任务的超长输出。仅按 out_… 编号查看，需要时打印选中的部分。
 */
declare const outputs: {
    /**
     * 分段读取超长输出，按 UTF-8 字节从 0 开始，默认读取 4096 字节，沿 nextOffset 续读。
     * limit 为 4 到 51200，bytes 是全文字节数。nextOffset 为 null 表示已读完。
     * @example
     * console.log(outputs.read(id, { offset: 0, limit: 1024 }).text);
     */
    read(id: string, options?: { offset?: number; limit?: number }): { text: string; offset: number; bytes: number; nextOffset: number | null };

    /**
     * 按字面关键词查找超长输出，返回命中的字节位置和片段，可用 nextOffset 续查。
     * keyword 最多 512 字节。limit 为 1 到 20，默认 10。按需打印命中片段。
     * @example
     * console.log(outputs.search(id, { keyword: "Error" }).matches);
     */
    search(id: string, options: { keyword: string; offset?: number; limit?: number }): { matches: { offset: number; excerpt: string }[]; nextOffset: number | null };
};
