/**
 * 智慧树「AI 智慧课程」适配器。
 *
 * 仅读取当前登录账号在页面上正常加载的接口响应，不逆向 secretStr、不伪造请求。
 * 换平台时可参考本文件实现同名导出接口。
 */

export const id = 'zhihuishu-ai';
export const name = '智慧树 AI 智慧课程';
export const origin = 'https://ai-smart-course-student-pro.zhihuishu.com';
export const manifestApi = 'get-course-knowledge-dic';
export const resourceApi = 'list-knowledge-resource';
export const apiOrigin = 'https://kg-ai-run.zhihuishu.com';

const isId = (value) => typeof value === 'string' && /^\d+$/.test(value);

export function matchUrl(url) {
  const parsed = URL.parse(url || '');
  return parsed?.origin === origin && !parsed.username && !parsed.password;
}

/** 从课程页 URL 解析 courseId / classId / nodeUid */
export function parseUrl(url) {
  if (!matchUrl(url)) return {};
  const u = new URL(url).pathname;
  let m = u.match(/^\/learnPage\/(\d+)\/(\d+)(?:\/(\d+))?\/?$/);
  if (m) return { courseId: m[1], nodeUid: m[2], classId: m[3] || null };
  m = u.match(/^\/singleCourse\/(?:knowledgeStudy|courseware)\/(\d+)(?:\/(\d+))?\/?$/);
  if (m) return { courseId: m[1], classId: m[2] || null, nodeUid: null };
  return {};
}

export function entryUrl({ courseId, classId, nodeUid }) {
  if (!courseId) throw new Error('缺少 courseId');
  if (nodeUid && classId) {
    return `${origin}/learnPage/${courseId}/${nodeUid}/${classId}?catalogActiveTab=personal`;
  }
  if (classId) return `${origin}/singleCourse/knowledgeStudy/${courseId}/${classId}`;
  return `${origin}/singleCourse/knowledgeStudy/${courseId}`;
}

/** 逐知识点整页导航地址（必须用 Page.navigate，不能用 router.push） */
export function nodeUrl({ courseId, classId, nodeUid }) {
  if (![courseId, classId, nodeUid].every(isId)) throw new Error('知识点链接缺少有效的课程、班级或知识点 ID');
  return `${origin}/learnPage/${courseId}/${nodeUid}/${classId}?catalogActiveTab=personal`;
}

/** 从 get-course-knowledge-dic 响应提取知识点树 */
export function parseManifest(logText) {
  const data = typeof logText === 'string' ? JSON.parse(logText).data : logText?.data;
  if (!data || !Array.isArray(data.themeList)) return [];
  const nodes = [];
  for (const theme of data.themeList) {
    for (const sub of theme.subThemeList || []) {
      for (const k of sub.knowledgeList || []) {
        const nodeId = String(k.knowledgeId);
        if (!isId(nodeId) || (typeof k.knowledgeId === 'number' && !Number.isSafeInteger(k.knowledgeId))) {
          throw new Error('课程清单包含无效的知识点 ID');
        }
        nodes.push({
          id: nodeId,
          name: k.knowledgeName,
          theme: theme.themeName,
          sub: sub.themeName,
          resourceCount: k.resourceCount ?? null,
        });
      }
    }
  }
  return nodes;
}

/** 从 list-knowledge-resource 响应提取资源列表 */
export function parseResources(logText) {
  const data = typeof logText === 'string' ? JSON.parse(logText).data : logText?.data;
  if (!Array.isArray(data?.resourceList)) throw new Error('资源响应缺少有效清单');
  return data.resourceList.flatMap((entry) => {
    const resource = entry?.resourcesDetail || entry;
    if (typeof resource?.resourcesUrl !== 'string') return [];
    return [{
      resourcesUrl: resource.resourcesUrl,
      resourcesName: resource.resourcesName,
      resourcesFileName: resource.resourcesFileName,
      resourcesSuffix: resource.resourcesSuffix,
      resourcesSize: resource.resourcesSize,
      resourcesUid: resource.resourcesUid,
    }];
  });
}

/** 统一字段格式；直链 resourcesUrl 是去重键 */
export function normalizeResource(entry, node) {
  const rd = entry?.resourcesDetail || entry;
  if (!rd || !rd.resourcesUrl) return null;
  return {
    url: rd.resourcesUrl,
    name: rd.resourcesName || rd.resourcesFileName || `resource_${rd.resourcesUid || ''}`,
    suffix: String(rd.resourcesSuffix || '').toLowerCase(),
    size: rd.resourcesSize ? Number(rd.resourcesSize) : 0,
    uid: rd.resourcesUid || null,
    chapter: node?.theme || null,
  };
}
