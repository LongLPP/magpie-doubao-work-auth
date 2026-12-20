# ACP 多账号集成验证

本文件记录 PR #43 的可重复验证步骤。真实账号凭据不会写入仓库。

## 单账号验证

1. 在本机运行 `doubao login`。
2. 使用 `doubao auth status` 获取用户 ID。
3. 在 magpie 登录方式中选择“从本机豆包 CLI 账号添加”。
4. 选择 `acp-` 模型发送请求。
5. 确认请求成功，且使用对应 CLI 账号的登录态。

## 多账号验证

准备两个已登录的 CLI 用户 ID。分别添加两个账号后，连续发送请求并在账号之间切换。切换时旧 ACP 进程树会先退出，目标账号的隔离根会通过 `USERPROFILE` 注入。模型列表刷新不会触发切号。

## 自动化验证

```sh
for f in test/*.test.mjs; do node --test "$f" || exit 1; done
```

测试只使用临时目录和假 agent，不访问真实 CLI 凭据目录。
