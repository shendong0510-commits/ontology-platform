// 平台自绘单色线性图标集：统一 20 格画布、1.5 线宽与圆角端点，颜色跟随文字。
import type { ReactElement, ReactNode } from 'react';

/** 图标组件通用属性。 */
export interface IconProps {
  size?: number;
  strokeWidth?: number;
  className?: string;
}

/** 统一图标组件签名，便于按钮、菜单与空状态复用。 */
export type IconComponent = (props: IconProps) => ReactElement;

const SOLID = { fill: 'currentColor' } as const;

/** 基于 20 格网格生成固定描边风格的自绘 SVG 图标组件。 */
function createIcon(name: string, body: ReactNode): IconComponent {
  const Icon = ({ size = 16, strokeWidth = 1.5, className }: IconProps): ReactElement => (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      {body}
    </svg>
  );
  Icon.displayName = name;
  return Icon;
}

export const IconTrash = createIcon(
  'IconTrash',
  <>
    <path d="M3.5 5.25h13M8 5V3h4v2M5 5.5l.75 10.25c0 .7.55 1.25 1.25 1.25h6c.7 0 1.25-.55 1.25-1.25L15 5.5" />
    <path d="M8.25 8.25v5.5M11.75 8.25v5.5" />
  </>,
);

/* ── 导航与工作台入口图标 ── */

/** 侧边栏开合：窗口左侧一栏，栏内两道短线。 */
export const GSidebar = createIcon(
  'GSidebar',
  <>
    <rect x="2.75" y="3.75" width="14.5" height="12.5" rx="2.5" />
    <path d="M7.75 3.75v12.5" />
    <path d="M4.75 7h1M4.75 9.5h1" />
  </>,
);

/** 总览：四个对象块，左上实心。 */
export const GOverview = createIcon(
  'GOverview',
  <>
    <rect x="3" y="3" width="5.75" height="5.75" rx="1.5" {...SOLID} />
    <rect x="11.25" y="3" width="5.75" height="5.75" rx="1.5" />
    <rect x="3" y="11.25" width="5.75" height="5.75" rx="1.5" />
    <rect x="11.25" y="11.25" width="5.75" height="5.75" rx="1.5" />
  </>,
);

/** 对象类型：外框表示类型，内部实心块表示对象。 */
export const GObject = createIcon(
  'GObject',
  <>
    <rect x="3" y="3" width="14" height="14" rx="4" />
    <rect x="7.5" y="7.5" width="5" height="5" rx="1.25" {...SOLID} />
  </>,
);

/** 链接类型：两个对象之间由一条关系连接。 */
export const GLink = createIcon(
  'GLink',
  <>
    <rect x="2.75" y="11.25" width="6" height="6" rx="1.6" {...SOLID} />
    <rect x="11.25" y="2.75" width="6" height="6" rx="1.6" />
    <path d="M8.3 11.7 11.7 8.3" />
  </>,
);

/** 类型图：分层节点经两条曲线汇向目标对象。 */
export const GGraph = createIcon(
  'GGraph',
  <>
    <rect x="2.5" y="2.75" width="5.5" height="5.5" rx="1.5" />
    <rect x="2.5" y="11.75" width="5.5" height="5.5" rx="1.5" />
    <rect x="12" y="7.25" width="5.5" height="5.5" rx="1.5" {...SOLID} />
    <path d="M8 5.5c2.25 0 1.75 4.5 4 4.5M8 14.5c2.25 0 1.75-4.5 4-4.5" />
  </>,
);

/** 行动类型：指针作用于对象。 */
export const GAction = createIcon(
  'GAction',
  <>
    <path d="M13.5 9.5v-4a3 3 0 0 0-3-3h-5a3 3 0 0 0-3 3v5a3 3 0 0 0 3 3h4" />
    <path d="m10.5 10.5 7 2.4-3.3 1.3-1.3 3.3z" {...SOLID} />
  </>,
);

/** 函数与查询：由对象构成的比率符号。 */
export const GRule = createIcon(
  'GRule',
  <>
    <rect x="7.5" y="2.25" width="5" height="5" rx="1.3" {...SOLID} />
    <path d="M4 10h12" />
    <rect x="7.5" y="12.75" width="5" height="5" rx="1.3" />
  </>,
);

/** 可复用定义：叠层模板结构。 */
export const GReusable = createIcon(
  'GReusable',
  <>
    <path d="M6.5 6.5v-1a3 3 0 0 1 3-3h5a3 3 0 0 1 3 3v5a3 3 0 0 1-3 3h-1" />
    <rect x="2.5" y="6.5" width="11" height="11" rx="3" />
    <rect x="5.75" y="9.75" width="4.5" height="4.5" rx="1.2" {...SOLID} />
  </>,
);

/** 数据资产：顶面实心的存储柱。 */
export const GData = createIcon(
  'GData',
  <>
    <ellipse cx="10" cy="5" rx="6.5" ry="2.5" {...SOLID} />
    <path d="M3.5 5v10c0 1.38 2.91 2.5 6.5 2.5s6.5-1.12 6.5-2.5V5" />
    <path d="M3.5 10c0 1.38 2.91 2.5 6.5 2.5s6.5-1.12 6.5-2.5" />
  </>,
);

/** 对象浏览：放大镜中包裹单个对象。 */
export const GExplore = createIcon(
  'GExplore',
  <>
    <circle cx="8.75" cy="8.75" r="5.75" />
    <rect x="6.75" y="6.75" width="4" height="4" rx="1.1" {...SOLID} />
    <path d="m13 13 4.25 4.25" />
  </>,
);

/** 健康检查：折线脉搏波形。 */
export const GHealth = createIcon(
  'GHealth',
  <path d="M2.5 10h3.25l2-4.5 3.5 9 2-4.5h4.25" />,
);

/** 发布与历史：版本时间线，最新节点实心。 */
export const GRelease = createIcon(
  'GRelease',
  <>
    <rect x="3" y="2.75" width="5" height="5" rx="1.4" {...SOLID} />
    <path d="M5.5 7.75v4.5" />
    <rect x="3" y="12.25" width="5" height="5" rx="1.4" />
    <path d="M11 5.25h6M11 14.75h4.5" />
  </>,
);

/** 行动记录：锯齿底边回执单。 */
export const GLog = createIcon(
  'GLog',
  <>
    <path d="M4.5 3.75A1.25 1.25 0 0 1 5.75 2.5h8.5a1.25 1.25 0 0 1 1.25 1.25V17.5l-2.2-1.25-2.2 1.25-2.2-1.25-2.2 1.25-2.2-1.25z" />
    <path d="M7.5 6.5h5M7.5 9.75h5M7.5 13h2.5" />
  </>,
);

/** 消费应用：窗口内呈现对象卡片。 */
export const GApp = createIcon(
  'GApp',
  <>
    <rect x="2.5" y="3.5" width="15" height="13" rx="2.5" />
    <path d="M2.5 7.25h15" />
    <rect x="5.25" y="9.75" width="4" height="4" rx="1.1" {...SOLID} />
    <path d="M12 11.75h2.75" />
  </>,
);

/** 成员与权限：主从双人轮廓。 */
export const GMembers = createIcon(
  'GMembers',
  <>
    <circle cx="7.5" cy="6.75" r="2.75" {...SOLID} />
    <path d="M2.5 17a5 5 0 0 1 10 0" />
    <circle cx="13.75" cy="6.25" r="2.25" />
    <path d="M13.25 11.5a4.25 4.25 0 0 1 4.25 4.25" />
  </>,
);

/** Agent 入口：对话框内包裹对象。 */
export const GAgent = createIcon(
  'GAgent',
  <>
    <path d="M5 3.5h10A2.5 2.5 0 0 1 17.5 6v5.5A2.5 2.5 0 0 1 15 14H9.5l-3.5 3v-3H5a2.5 2.5 0 0 1-2.5-2.5V6A2.5 2.5 0 0 1 5 3.5z" />
    <rect x="7.75" y="6.5" width="4.5" height="4.5" rx="1.2" {...SOLID} />
  </>,
);

/** 改动单：框内包含加减符号。 */
export const GChanges = createIcon(
  'GChanges',
  <>
    <rect x="3" y="3" width="14" height="14" rx="3.5" />
    <path d="M10 5.75v4.5M7.75 8h4.5M7.75 13.5h4.5" />
  </>,
);

/** 搜索：单色放大镜。 */
export const GSearch = createIcon(
  'GSearch',
  <>
    <circle cx="8.75" cy="8.75" r="5.75" />
    <path d="m13 13 4.25 4.25" />
  </>,
);

/** 产品标志：圆环叠加实心对象块，描边取当前浅灰栏表面色以保持叠压清晰。 */
export function BrandMark({ size = 18, className }: { size?: number; className?: string }): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" className={className} aria-hidden="true">
      <circle cx="8.75" cy="11.25" r="6" stroke="currentColor" strokeWidth="2" />
      <rect
        x="11.5"
        y="2"
        width="6.5"
        height="6.5"
        rx="1.75"
        fill="currentColor"
        style={{ stroke: 'var(--ui-bg-sidebar, #f6f6f5)' }}
        strokeWidth="1.75"
      />
    </svg>
  );
}

/* ── 通用交互操作图标（统一 20 格画布、1.5 线宽） ── */

/** 关闭符号。 */
export const IconClose = createIcon(
  'IconClose',
  <>
    <path d="M5 5l10 10" />
    <path d="M15 5 5 15" />
  </>,
);

/** 新建或添加符号。 */
export const IconPlus = createIcon(
  'IconPlus',
  <>
    <path d="M10 4.25v11.5" />
    <path d="M4.25 10h11.5" />
  </>,
);

/** 勾选确认符号。 */
export const IconCheck = createIcon('IconCheck', <path d="m4.5 10.5 3.5 3.5 7.5-8" />);

/** 向下展开箭头。 */
export const IconChevronDown = createIcon('IconChevronDown', <path d="m5.5 7.75 4.5 4.5 4.5-4.5" />);

/** 向右展开箭头。 */
export const IconChevronRight = createIcon('IconChevronRight', <path d="m7.75 5.5 4.5 4.5-4.5 4.5" />);

/** 复制符号。 */
export const IconCopy = createIcon(
  'IconCopy',
  <>
    <rect x="7" y="7" width="9.5" height="9.5" rx="2" />
    <path d="M13 7V5a1.5 1.5 0 0 0-1.5-1.5H5A1.5 1.5 0 0 0 3.5 5v6.5A1.5 1.5 0 0 0 5 13h2" />
  </>,
);

/** 更多操作水平三点符号。 */
export const IconMore = createIcon(
  'IconMore',
  <>
    <circle cx="4.75" cy="10" r="1.15" {...SOLID} />
    <circle cx="10" cy="10" r="1.15" {...SOLID} />
    <circle cx="15.25" cy="10" r="1.15" {...SOLID} />
  </>,
);

/** 错误警示圆圈感叹号。 */
export const IconAlertCircle = createIcon(
  'IconAlertCircle',
  <>
    <circle cx="10" cy="10" r="7.25" />
    <path d="M10 6.5v4.25" />
    <circle cx="10" cy="13.75" r="0.6" {...SOLID} />
  </>,
);

/** 警告三角感叹号。 */
export const IconAlertTriangle = createIcon(
  'IconAlertTriangle',
  <>
    <path d="M8.85 3.6a1.3 1.3 0 0 1 2.3 0l6 10.65a1.3 1.3 0 0 1-1.15 1.95H4a1.3 1.3 0 0 1-1.15-1.95z" />
    <path d="M10 7.75v3.5" />
    <circle cx="10" cy="13.75" r="0.55" {...SOLID} />
  </>,
);

/** 信息提示圆圈符号。 */
export const IconInfo = createIcon(
  'IconInfo',
  <>
    <circle cx="10" cy="10" r="7.25" />
    <path d="M10 9.25v4.25" />
    <circle cx="10" cy="6.5" r="0.6" {...SOLID} />
  </>,
);

/** 成功状态圆圈勾选符号。 */
export const IconCheckCircle = createIcon(
  'IconCheckCircle',
  <>
    <circle cx="10" cy="10" r="7.25" />
    <path d="m6.75 10.25 2.25 2.25 4.25-4.75" />
  </>,
);

/** 刷新或重试符号。 */
export const IconRefresh = createIcon(
  'IconRefresh',
  <>
    <path d="M16.25 10a6.25 6.25 0 1 1-1.6-4.2" />
    <path d="M16.25 3.75v3.5h-3.5" />
  </>,
);

/** 外部链接跳转符号。 */
export const IconExternalLink = createIcon(
  'IconExternalLink',
  <>
    <path d="M11.5 3.5h5v5" />
    <path d="M9.5 10.5 16.5 3.5" />
    <path d="M15.5 11.5v3.25a1.75 1.75 0 0 1-1.75 1.75H5.25a1.75 1.75 0 0 1-1.75-1.75V6.25A1.75 1.75 0 0 1 5.25 4.5H8.5" />
  </>,
);

/** 设置齿轮符号。 */
export const IconSettings = createIcon(
  'IconSettings',
  <>
    <circle cx="10" cy="10" r="2.75" />
    <path d="M10 2.75v2M10 15.25v2M2.75 10h2M15.25 10h2M4.85 4.85l1.4 1.4M13.75 13.75l1.4 1.4M15.15 4.85l-1.4 1.4M6.25 13.75l-1.4 1.4" />
  </>,
);
