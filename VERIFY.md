# PR #43 验证记录

## 已覆盖

- CLI 账号扫描、导入、导出和原子切换
- 凭据篡改校验与加密快照
- `USERPROFILE` 隔离数据根
- ACP client 环境注入和重启
- `cliUid` 路由、非法绑定和网页账号兼容
- 模型列表缓存不触发切号（非活跃账号有缓存返回自身缓存，无缓存退到活跃账号清单；两条均有回归测试）
- 同一 CLI 账号重复添加时刷新凭据

## 执行命令

```sh
for f in test/*.test.mjs; do node --test "$f" || exit 1; done
npm pack --dry-run
```

真实账号集成验证需要两套可用的豆包 CLI 登录态。自动化测试不会读取真实用户数据。
