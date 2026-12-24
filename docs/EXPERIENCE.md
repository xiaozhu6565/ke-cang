# 智慧树 AI 课程适配笔记

[课藏](../README.md) 依赖课程页实际发出的请求。下列路由和响应字段来自早期实测，平台更新后应以获准访问的测试课程重新核对。离线测试使用脱敏样例，覆盖 79 个知识点去重为 14 个资源。

## 页面和接口

| 路由 | 用途 |
|---|---|
| `/learnPage/:courseId/:nodeUid/:classId?catalogActiveTab=personal` | 单个知识点学习页 |
| `/singleCourse/knowledgeStudy/:courseId/:classId` | 课程学习入口 |
| `/singleCourse/courseware/:courseId/:classId` | 另一种课程入口，实际课程可以没有独立课件目录 |

适配器匹配 `https://ai-smart-course-student-pro.zhihuishu.com` 的课程页。它观察 `https://kg-ai-run.zhihuishu.com` 上路径末段匹配的两个接口。

| 接口 | 使用字段 |
|---|---|
| `get-course-knowledge-dic` | `data.themeList[].subThemeList[].knowledgeList[]` 中的知识点 ID、名称及资源数 |
| `list-knowledge-resource` | `data.resourceList[].resourcesDetail` 中的资源地址、名称、后缀、大小和资源 ID |

侧栏切换知识点会触发整页跳转。单独修改 SPA 路由可能让 URL 改变而资源保持原样。采集使用 `Page.navigate`，等待目标页面的新文档再解析响应。

## 采集与下载

- 用 `Page.addScriptToEvaluateOnNewDocument` 注入观察钩子。XHR 使用 JSON 模式时从 `response` 取值，文本模式使用 `responseText`。
- 钩子限定课程页和目标接口，适配器只保存提取出的字段。请求头、请求正文、其他接口和原始响应都无需落盘。
- 同一个资源在多个知识点下可以有不同的资源 ID。当前按完整资源地址去重，并保留关联的知识点。
- 按课程和班级验证断点。具有有效空清单的节点已经完成，超时或返回错误结构的节点下次继续检测。
- 资源元数据的文件大小可能和下载响应不同。优先使用下载响应的长度。强 ETag 和匹配的 `Content-Range` 用于校验续传，文件头和常见格式标记用于基础检查。

## 适配其他平台

1. 使用独立浏览器，打开一个获准下载资料的测试课程。
2. 在开发者工具中确认课程路由、知识点清单和资源接口。记录所需字段，避免把真实资源地址、用户数据或登录凭据写进测试和文档。
3. 在 `adapters/` 中定义课程页来源、接口来源、精确路径末段和响应解析。用脱敏样例验证空清单、错误响应和重复资源。
4. 用获准归档的小课程验证登录、导航、断点、下载和清理。校验之后关闭独立浏览器。
