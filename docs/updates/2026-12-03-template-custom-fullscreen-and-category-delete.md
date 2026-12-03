# 自建模板的全屏编辑 + 内置分类可删除

两条反馈：

> 1 修复 BUG，模板库中自建的模板没有「全屏编辑」的选项；
> 2 系统自带的模板分类也要有删除的按钮

## 改动

### 1. 自建模板弹窗补上「全屏编辑」

内置条目的「写入我的模板」早就有三栏全屏（说明 / 实时预览 / 代码），自建模板的
新建·编辑弹窗却只有一个 720px 的表单，长代码只能在小框里滚。现在两条路共用一个外壳：

- 弹窗 footer 左侧加「全屏编辑 / 退出全屏」，宽度在 720px 与 `var(--app-viewport-width)` 之间切换，
  `className` 加 `is-fullscreen`，样式与交互跟内置条目那套一致（Esc / 关闭时复位）。
- 全屏态是「属性薄带 + 三栏」：薄带里是分类 / 名称 / 难度 / 标签 / 复杂度 / 出处这些短字段，
  下面 01 MD 说明（CodeEditor）· 02 实时预览（`TemplateDocument`）· 03 C++ 代码（CodeEditor）。
  窄屏（≤920px）沿用既有断点折成一栏。
- 中栏的实时预览要**跟着输入变**，所以用 `Form.useWatch` 订阅字段值，而不是提交时才取值；
  两个 CodeEditor 通过 `<Form.Item noStyle>` 绑在同一份表单上，保存路径与普通态完全相同
  （`form.validateFields` 照样能校验到这两个字段）。
- 顺手修了两个连带问题：
  - 全屏时 `.template-writer` 的 `height: 100%` 没有可继承的高度 —— antd `Form` 自身是 auto 高度，
    三栏只按内容长高、底部空一大块。新增 `.template-writer-form.is-fullscreen` 让 Form 也撑满。
  - 新建时的分类兜底值原本写死 `'basic'`（不是合法 key），改成当前分类或首个可见分类。

### 2. 系统自带的模板分类也能删

内置大纲是代码里的常量（`curriculum.ts`），真删要改代码，所以「删除」落地成**按用户隐藏**：

- 新表 `template_hidden_categories(user_id, category_key)`（`CREATE TABLE IF NOT EXISTS`，
  老库启动即建）。`DELETE /api/templates/categories/:key` 对内置 key 写一条隐藏记录，
  返回 `{ ok: true, deletedTemplates: 0, hidden: true }`；自建标签仍是真删（有模板时仍要 `force=1`）。
- 新增 `POST /api/templates/categories/:key/restore`：删掉隐藏记录，分类连同进度原样回来。
  模板库侧栏底部出现「已删除 N」，点开是恢复清单 —— 删了就找不回来的入口不该给。
- 隐藏的影响面统一收在 `listHiddenCategories()`：模板库分类列表、`categoryExists`（不能往看不见的
  分类里写模板）、AI 的目标标签清单与模板摘要、`nextTemplate` 的下一课推荐都按它过滤，
  避免出现「删掉的分类又被下一课推荐出来」这类死链。
- 统计口径跟着可见课程走：`total = 可见内置课程数`，`mastered / learning` 也只数可见模板，
  否则删一个分类后分母变小、分子不变，会出现 `12/9` 这种读不通的数字。
- **分类下还挂着自建模板时一律拒绝**（409 + count）：那些模板是用户自己的东西，不能因为删分类
  就一起消失，也不静默挪到别的分类；前端提前把话说清楚（info 弹窗指路「先改分类再删」），
  而不是让用户点完吃一个报错。

## 验证

- 临时起 dev server（指向 `server/config.json` 里那份 demo 数据，不动真实库）实测：
  自建模板全屏三栏 `x = 18 / 440 / 991`、等高 703px；改「模板名称」时预览标题与弹窗标题即时跟随；
  从全屏态直接保存成功；删「基础算法」→ 侧栏消失、出现「已删除 1」→ 恢复后回到原位置且顺序不变。
- `server/test/templates-custom.test.ts`：内置分类删除 = 隐藏、`total` 跟着变小、`next` 不推荐隐藏分类、
  恢复后 `total` 回到 `TEMPLATE_TOTAL`、有自建模板时 `force=1` 也 409、把模板移走后可删。
- `npm run typecheck` / `npm run lint` / `npm run check:tokens` / `npm test`（server 1760、
  client 731）全绿。
