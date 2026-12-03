import type { Page } from '@playwright/test';

/** 经 REST 发布一组定义，给浏览器用例准备数据。名字用图书、分馆，与业务仓库无关。 */
export interface LibraryModel {
  branch: string;
  book: string;
  link: string;
  group: string;
  shelf: string;
  versions: number[];
}

export const libraryNames = (suffix: string) => ({
  branch: '分馆' + suffix,
  book: '图书' + suffix,
  link: '分馆藏书' + suffix,
  group: '馆藏' + suffix,
  shelf: '书架' + suffix,
});

/** 第一次提交：分馆、图书、藏书关系、馆藏分组，以及没有依赖的书架；第二次提交只改图书，形成图书修订 2。 */
export async function publishLibrary(page: Page, suffix: string, profile = 'workspace'): Promise<LibraryModel> {
  await page.goto(profile === 'workspace' ? '/' : `/p/${profile}/home`);
  await page.waitForURL(`**/p/${profile}/home`);
  await page.waitForFunction(name => JSON.parse(sessionStorage.getItem('ontology.sessions.v1') ?? '{}')[name]?.grants.operator, profile);
  return page.evaluate(
    async ({ suffix, names, profile }) => {
      const token = JSON.parse(sessionStorage.getItem('ontology.sessions.v1')!)[profile].grants.operator.token;
      const call = async (path: string, method = 'GET', body?: unknown, key = false) => {
        const reply = await fetch('/api/v1/profiles/' + profile + path, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
            ...(key ? { 'Idempotency-Key': crypto.randomUUID() } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const json = await reply.json();
        if (!reply.ok) throw new Error(path + ' ' + JSON.stringify(json.error ?? json));
        return json;
      };
      const common = (kind: string, apiName: string, displayName: string) => ({
        kind,
        rid: `ri.ontology.${kind}.` + crypto.randomUUID(),
        apiName,
        displayName,
        description: '',
        aliases: [],
        status: 'experimental',
        owner: 'local-owner',
        protected: false,
        version: 1,
      });
      const prop = (apiName: string, displayName: string, required = true) => ({
        ...common('property', apiName, displayName),
        dataType: { base: 'string', array: false },
        required,
        visibility: 'normal',
        sharedPropertyType: null,
        valueType: null,
      });
      const type = (apiName: string, displayName: string) => ({
        ...common('objectType', apiName, displayName),
        properties: [prop('id', '编号'), prop('name', '名称')],
        primaryKey: 'id',
        titleProperty: 'name',
        implements: [],
        capabilities: {},
      });
      const op = (value: { kind: string; rid: string }, current?: number) => ({
        opId: crypto.randomUUID(),
        op: current ? 'replaceResource' : 'createResource',
        resourceKind: value.kind,
        rationale: '浏览器用例',
        sourceRefs: [{ sourceId: 'manual', locator: 'UI' }],
        ...(current ? { targetRid: value.rid, expectedResourceVersion: current } : {}),
        value,
      });
      const publish = async (summary: string, operations: unknown[]) => {
        const version = (await call('/metadata/resources?pageSize=1')).readContext.ontologyVersion as number;
        const body = { summary, base_version: version, operations, observations: [] };
        const cs = (await call('/changesets', 'POST', body, true)).data;
        const check = (await call(`/changesets/${cs.id}/check`, 'POST', { revision: cs.revision })).data;
        if (!check.valid) throw new Error('check ' + JSON.stringify(check.errors));
        const confirm = {
          revision: check.revision,
          digest: check.digest,
          acknowledgedWarnings: check.warnings.map((rule: { ruleId: string }) => rule.ruleId),
          comment: summary,
        };
        return (await call(`/changesets/${cs.id}/publish`, 'POST', confirm, true)).data.ontologyVersion as number;
      };
      const branch = type('Branch' + suffix, names.branch);
      const book = type('Book' + suffix, names.book);
      const shelf = type('Shelf' + suffix, names.shelf);
      const link = {
        ...common('linkType', 'BranchBook' + suffix, names.link),
        source: branch.apiName,
        target: book.apiName,
        sourceToTarget: { apiName: 'books', displayName: '藏书', cardinality: 'MANY' },
        targetToSource: { apiName: 'branch', displayName: '所属分馆', cardinality: 'ONE' },
      };
      const group = {
        ...common('typeGroup', 'Collection' + suffix, names.group),
        members: [branch.apiName, book.apiName],
        color: '#607d8b',
        displayOrder: 0,
      };
      const first = await publish('建立馆藏' + suffix, [op(branch), op(book), op(shelf), op(link), op(group)]);
      const changed = {
        ...book,
        description: '可借阅的馆藏图书',
        properties: [...book.properties, prop('isbn', 'ISBN', false)],
      };
      const second = await publish('图书增加 ISBN' + suffix, [op(changed, 1)]);
      return {
        branch: branch.rid,
        book: book.rid,
        link: link.rid,
        group: group.rid,
        shelf: shelf.rid,
        versions: [first, second],
      };
    },
    { suffix, names: libraryNames(suffix), profile },
  );
}

/** 已生效的类型 API 名和本体版本；用来确认未保存的改动没有进入本体。 */
export const committed = (page: Page) =>
  page.evaluate(async () => {
    const token = JSON.parse(sessionStorage.getItem('ontology.sessions.v1')!).workspace.grants.operator.token;
    const headers = { Authorization: `Bearer ${token}` };
    const resources = await (
      await fetch('/api/v1/profiles/workspace/metadata/resources?pageSize=200', { headers })
    ).json();
    const changesets = await (await fetch('/api/v1/profiles/workspace/changesets', { headers })).json();
    return {
      version: resources.readContext.ontologyVersion as number,
      names: resources.data.items.map((item: { apiName: string }) => item.apiName) as string[],
      openChangesets: (changesets.data.items ?? changesets.data).filter(
        (cs: { state: string }) => !['merged', 'closed'].includes(cs.state),
      ).length as number,
    };
  });
