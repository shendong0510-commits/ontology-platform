import { Icon, Tag } from '@blueprintjs/core';
import { useCallback } from 'react';
import { useLoad } from '@/lib/api/api';
import { ErrorView, Loading } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import { isFunction, runnableVersions } from '@/lib/api/functionsApi';
import { mcpCatalogText as text } from '@/lib/text/uiText';

/**
 * 外部 Agent 能通过消费 MCP 调用的工具目录，取自离线 OpenAPI 的 x-mcp-tools（协议说明，不需要登录）。
 * 实际 tools/list 会按令牌的范围与操作再过滤，这里明确写出；执行、批准类能力不在目录里，也一并说明。
 */
interface Tool {
  name: string;
  description?: string | null;
  inputSchema?: { required?: string[]; properties?: Record<string, unknown> };
}

async function loadTools(signal: AbortSignal): Promise<Tool[]> {
  const response = await fetch('/api/openapi.json', { signal, cache: 'no-store' });
  if (!response.ok) throw new Error(String(response.status));
  const document = (await response.json()) as { paths?: Record<string, Record<string, { 'x-mcp-tools'?: Tool[] }>> };
  return document.paths?.['/mcp/consume']?.get?.['x-mcp-tools'] ?? [];
}

const groups: { title: string; names: string[] }[] = [
  { title: text.groups.ontology, names: ['describe_ontology', 'get_type'] },
  { title: text.groups.objects, names: ['search_objects', 'get_object', 'traverse_link', 'search_interface_objects'] },
  { title: text.groups.compute, names: ['aggregate_objects', 'run_function'] },
  { title: text.groups.sets, names: ['list_saved_object_sets', 'get_saved_object_set'] },
];

export function McpToolCatalog() {
  const { resources } = useWorkspace();
  const functions = (resources ?? []).filter(isFunction).filter(fn => runnableVersions(fn).length > 0);
  const loader = useCallback((signal: AbortSignal) => loadTools(signal), []);
  const load = useLoad('mcp-tool-catalog', loader);
  if (load.error) return <ErrorView error={load.error} retry={load.retry} />;
  if (!load.data) return <Loading />;
  const tools = load.data;
  const placed = new Set(groups.flatMap(group => group.names));
  const others = tools.filter(tool => !placed.has(tool.name));
  const byName = new Map(tools.map(tool => [tool.name, tool]));
  return (
    <section className="mcp-catalog" aria-labelledby="mcp-catalog-title">
      <header>
        <h3 id="mcp-catalog-title">{text.title}</h3>
        <Tag minimal>{text.count(tools.length)}</Tag>
        <span>{text.filtered}</span>
      </header>
      <div className="mcp-catalog-groups">
        {[
          ...groups,
          ...(others.length ? [{ title: text.groups.other, names: others.map(tool => tool.name) }] : []),
        ].map(group => {
          const present = group.names.flatMap(name => byName.get(name) ?? []);
          if (!present.length) return null;
          return (
            <section key={group.title}>
              <h4>{group.title}</h4>
              <ul>
                {present.map(tool => (
                  <li key={tool.name}>
                    <code>{tool.name}</code>
                    <span>{tool.description ?? '—'}</span>
                    {tool.inputSchema?.required?.length ? (
                      <small>
                        {text.required}：{tool.inputSchema.required.join('、')}
                      </small>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
        {functions.length > 0 && (
          <section className="mcp-catalog-functions">
            <h4>{text.functions}</h4>
            <ul>
              {functions.map(fn => (
                <li key={fn.rid}>
                  <code>{`fn_${fn.apiName}`}</code>
                  <span>
                    {resourceLabel(fn)}
                    {fn.description && `：${fn.description}`}
                  </span>
                  <small>{fn.parameters.map(param => param.displayName || param.apiName).join('、')}</small>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
      <p className="mcp-catalog-closed">
        <Icon icon="lock" size={12} />
        {text.closed}
      </p>
    </section>
  );
}
