# zh-cn-ui（内置插件）

- 名称：简体中文界面 Chinese UI
- 作者：tamako
- 版本：1.1.0（`dist/manifest.json`）
- 来源：用户本机 LearnHarness 数据目录中的已安装插件；本仓库仅做原样打包，未修改代码。
- 上游未随包提供 LICENSE 文件。若你重新分发包含此插件的 APK，请先向作者确认授权。

运行时启动时会把 `dist/` 复制到：

```text
/root/.yourtaich/data/plugins/zh-cn-ui/dist
```

并只在 `plugins-state.json` 缺少该条目时写入 `"zh-cn-ui": true`；用户之后在设置里关闭它，不会被重新打开。
