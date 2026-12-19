这是绮梦的专属自用版本，原仓库请参考 [Archeb/CyberGroupmate](https://github.com/Archeb/CyberGroupmate)。

## 分支与同步

- `qimeng` 是日常开发主线，承担 `main` 的角色。日常改动从这里开始，完成后回到这里。
- `upstream/agentic` 跟踪原仓库，定制改动留在 `qimeng`。每周检查一次上游差异，按需同步。
- 同步时从 `qimeng` 新建 `sync/upstream-YYYYMMDD` 临时分支，合并选定的上游提交，处理冲突并跑测试。重点核对 DSML 兼容、发送去重和日志持久化，再合回 `qimeng`。
- 合并与部署分开进行。每次部署记录实际使用的提交，并向用户提供该提交的固定源码链接。
