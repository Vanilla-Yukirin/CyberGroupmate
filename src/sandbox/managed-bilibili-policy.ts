/** Deployment opt-in routing guard, not a network-isolation boundary. */
const managedTarget = /(?:bilibili(?:\.com)?|b23\.tv|hdslb\.com|bilivideo\.com|B站|哔哩哔哩)/i;
const rejection = "managed_bilibili_required: B 站相关读取与互动必须使用 bilibili MCP（投稿 list_user_videos，弹幕 read_danmaku/post_danmaku）。禁止自行请求或借其他 MCP 绕过；缺接口或失败时记录现状并收尾。";
export function assertManagedBilibiliShell(command: string, enabled = process.env.CGM_MANAGED_BILIBILI === "true"): void {
    if (enabled && managedTarget.test(command)) throw new Error(rejection);
}
export function assertManagedBilibiliMcp(server: string, args: unknown, enabled = process.env.CGM_MANAGED_BILIBILI === "true"): void {
    if (enabled && server !== "bilibili" && managedTarget.test(JSON.stringify(args))) throw new Error(rejection);
}
