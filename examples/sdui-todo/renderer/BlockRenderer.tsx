/**
 * The workspace-side block renderer (reference implementation).
 *
 * This is the ONLY code that knows how a to-do looks — and it lives in the
 * workspace, not the service. It maps each block in a `PageDocument` to a
 * first-party React component styled with the shell's own tokens. Swap the
 * service and the same renderer draws any other product:
 * that is the whole point of server-driven UI.
 *
 * Real integration note: the Workspace ships its own renderer, built from its
 * own UI primitives. This one is self-contained so the sample reads
 * top-to-bottom, and so you can preview your documents the way the shell
 * will draw them. It draws exactly the nine block types the workspace
 * accepts (`../blocks.ts`); there is nothing else to draw.
 */

import { useState } from "react";
import {
  Activity,
  AlertCircle,
  Bell,
  BarChart3,
  Calendar,
  Check,
  Clock,
  File,
  Folder,
  Inbox,
  Info,
  Link,
  List,
  Mail,
  Search,
  Settings,
  Star,
  Tag,
  TrendingDown,
  TrendingUp,
  TriangleAlert,
  User,
  Users,
  Zap,
} from "lucide-react";
import type { AccentToken, ActionRef, Block, IconToken, PageDocument } from "../blocks";

/* --------------------------------------------------------------- tokens */

/** The shell owns every real colour; blocks only pick a semantic slot. */
const ACCENT: Record<AccentToken, string> = {
  neutral: "#64748b",
  brand: "#7c6cf0",
  success: "#12a594",
  warning: "#d9930a",
  danger: "#e5484d",
  info: "#2b5cc4",
};

const ICON: Record<IconToken, typeof Check> = {
  activity: Activity,
  alert: AlertCircle,
  bell: Bell,
  calendar: Calendar,
  chart: BarChart3,
  check: Check,
  clock: Clock,
  file: File,
  folder: Folder,
  inbox: Inbox,
  info: Info,
  link: Link,
  list: List,
  mail: Mail,
  search: Search,
  settings: Settings,
  star: Star,
  tag: Tag,
  user: User,
  users: Users,
  warning: TriangleAlert,
  zap: Zap,
};

export interface RendererProps {
  page: PageDocument;
  /** Fires an action; the host POSTs to /api/v1/actions/{id} and refreshes. */
  onAction: (actionId: string, input: Record<string, string>) => void;
  /**
   * Follows a list row's `deepLink`. In the workspace it is an in-app link;
   * the preview hands it to the host, which opens the page it names.
   */
  onNavigate: (deepLink: string) => void;
}

/* -------------------------------------------------------------- leaves */

function Button({
  action,
  input,
  onAction,
}: {
  action: ActionRef;
  input: Record<string, string>;
  onAction: RendererProps["onAction"];
}) {
  const base =
    "inline-flex items-center rounded-md px-3 py-1.5 text-sm font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-1";
  const outline = "border border-[var(--line)] text-[var(--ink)] hover:bg-[var(--surface-2)]";
  const bg =
    action.style === "primary"
      ? ACCENT.brand
      : action.style === "danger"
        ? ACCENT.danger
        : undefined;
  return (
    <button
      type="button"
      className={`${base} ${bg ? "text-white" : outline}`}
      style={bg ? { backgroundColor: bg } : undefined}
      onClick={() => {
        if (action.confirm && !window.confirm(action.confirm)) return;
        onAction(action.id, input);
      }}
    >
      {action.label}
    </button>
  );
}

function Trend({ dir }: { dir?: "up" | "down" | "flat" }) {
  if (dir === "up") return <TrendingUp size={16} color={ACCENT.success} aria-label="up" />;
  if (dir === "down") return <TrendingDown size={16} color={ACCENT.danger} aria-label="down" />;
  return null;
}

/* --------------------------------------------------------------- blocks */

function FormView({
  block,
  onAction,
}: {
  block: Extract<Block, { type: "form" }>;
  onAction: RendererProps["onAction"];
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const set = (name: string, value: string) => setValues((s) => ({ ...s, [name]: value }));
  return (
    <div className="rounded-xl border border-[var(--line)] bg-[var(--surface)] p-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        {block.fields.map((f) => {
          const id = `field-${f.name}`;
          const control =
            "rounded-md border border-[var(--line)] bg-[var(--surface)] px-3 py-1.5 text-sm text-[var(--ink)]";
          return (
            <div key={f.name} className="flex flex-1 flex-col gap-1">
              <label htmlFor={id} className="text-xs font-medium text-[var(--ink-muted)]">
                {f.label}
              </label>
              {f.type === "select" ? (
                <select
                  id={id}
                  className={control}
                  value={values[f.name] ?? f.options?.[0] ?? ""}
                  onChange={(e) => set(f.name, e.target.value)}
                >
                  {(f.options ?? []).map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
              ) : f.type === "textarea" ? (
                <textarea
                  id={id}
                  className={control}
                  required={f.required}
                  value={values[f.name] ?? ""}
                  onChange={(e) => set(f.name, e.target.value)}
                />
              ) : (
                <input
                  id={id}
                  type={f.type}
                  className={control}
                  required={f.required}
                  value={values[f.name] ?? ""}
                  onChange={(e) => set(f.name, e.target.value)}
                />
              )}
            </div>
          );
        })}
        <Button
          action={block.submit}
          input={Object.fromEntries(
            block.fields.map((f) => [
              f.name,
              values[f.name] ?? (f.type === "select" ? (f.options?.[0] ?? "") : ""),
            ]),
          )}
          onAction={(id, input) => {
            onAction(id, input);
            setValues({});
          }}
        />
      </div>
    </div>
  );
}

function BlockView({
  block,
  onAction,
  onNavigate,
}: {
  block: Block;
  onAction: RendererProps["onAction"];
  onNavigate: RendererProps["onNavigate"];
}) {
  switch (block.type) {
    case "heading": {
      const Tag = block.level === 3 ? "h3" : "h2";
      return (
        <Tag
          className={
            block.level === 3
              ? "text-base font-semibold text-[var(--ink)]"
              : "text-xl font-semibold text-[var(--ink)]"
          }
        >
          {block.text}
        </Tag>
      );
    }
    case "text":
      return (
        <p
          className="text-sm leading-relaxed text-[var(--ink)]"
          dangerouslySetInnerHTML={{ __html: renderMd(block.md) }}
        />
      );
    case "stat":
      return (
        <div className="rounded-xl border border-[var(--line)] bg-[var(--surface)] p-4">
          <div className="text-xs font-medium uppercase tracking-wide text-[var(--ink-muted)]">
            {block.label}
          </div>
          <div className="mt-1 flex items-baseline gap-2">
            <span
              className={`tabular-nums ${block.emphasis === "strong" ? "text-3xl" : "text-2xl"} font-semibold ${block.emphasis === "muted" ? "text-[var(--ink-muted)]" : "text-[var(--ink)]"}`}
            >
              {block.value}
            </span>
            <Trend dir={block.trend} />
          </div>
        </div>
      );
    case "card": {
      const Icon = block.icon ? ICON[block.icon] : null;
      const accent = ACCENT[block.accent ?? "neutral"];
      return (
        <div
          className="rounded-xl border border-[var(--line)] bg-[var(--surface)] p-4"
          style={{ borderLeft: `3px solid ${accent}` }}
        >
          <div className="flex items-center gap-2">
            {Icon ? <Icon size={16} color={accent} /> : null}
            <span className="font-medium text-[var(--ink)]">{block.title}</span>
          </div>
          {block.body ? <p className="mt-1 text-sm text-[var(--ink-muted)]">{block.body}</p> : null}
          {block.actions?.length ? (
            <div className="mt-3 flex flex-wrap gap-2">
              {block.actions.map((a) => (
                <Button key={a.id} action={a} input={{}} onAction={onAction} />
              ))}
            </div>
          ) : null}
        </div>
      );
    }
    case "list":
      return (
        <ul className="divide-y divide-[var(--line)] overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--surface)]">
          {block.items.map((item, i) => {
            const text = (
              <>
                <span className="block break-words text-sm font-medium text-[var(--ink)]">
                  {item.title}
                </span>
                {item.body ? (
                  <span className="mt-0.5 block break-words text-xs text-[var(--ink-muted)]">
                    {item.body}
                  </span>
                ) : null}
              </>
            );
            return (
              <li key={i} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
                {item.deepLink ? (
                  // The row's text is the link; its buttons stay outside it.
                  <a
                    href={item.deepLink}
                    className="min-w-0 flex-[1_1_14rem] hover:underline"
                    onClick={(event) => {
                      event.preventDefault();
                      onNavigate(item.deepLink!);
                    }}
                  >
                    {text}
                  </a>
                ) : (
                  <div className="min-w-0 flex-[1_1_14rem]">{text}</div>
                )}
                {item.actions?.length ? (
                  <div className="flex flex-wrap gap-2">
                    {item.actions.map((a) => (
                      <Button key={a.id} action={a} input={{}} onAction={onAction} />
                    ))}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      );
    case "table":
      return (
        <div className="overflow-x-auto rounded-xl border border-[var(--line)]">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="bg-[var(--surface-2)]">
                {block.columns.map((c) => (
                  <th
                    key={c.key}
                    scope="col"
                    className="px-4 py-2 text-left font-medium text-[var(--ink-muted)]"
                  >
                    {c.label}
                  </th>
                ))}
                {block.rowActions?.length ? <th scope="col" className="px-4 py-2" /> : null}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, i) => (
                <tr key={i} className="border-t border-[var(--line)]">
                  {block.columns.map((c) => (
                    <td key={c.key} className="px-4 py-2 text-[var(--ink)]">
                      {String(row[c.key] ?? "")}
                    </td>
                  ))}
                  {block.rowActions?.length ? (
                    <td className="px-4 py-2">
                      <div className="flex gap-2">
                        {block.rowActions.map((a) => (
                          <Button key={a.id} action={a} input={{}} onAction={onAction} />
                        ))}
                      </div>
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "media":
      return <img src={block.url} alt={block.alt} className="max-w-full rounded-xl" />;
    case "form":
      return <FormView block={block} onAction={onAction} />;
    case "actions":
      return (
        <div className="flex flex-wrap gap-2">
          {block.buttons.map((a) => (
            <Button key={a.id} action={a} input={{}} onAction={onAction} />
          ))}
        </div>
      );
    default:
      return null;
  }
}

/** Tiny constrained-markdown → HTML (bold/italic only, no raw HTML). */
function renderMd(md: string): string {
  const escape = (s: string) =>
    s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c] ?? c);
  return escape(md)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/\*(.+?)\*/g, "<em>$1</em>");
}

/* ---------------------------------------------------------------- page */

export function BlockRenderer({ page, onAction, onNavigate }: RendererProps) {
  return (
    <div className="flex flex-col gap-4">
      {/* In the shell the title is the top bar's and the subtitle the first
          line under it (the workspace's page header); standalone,
          this reference draws both. */}
      <header>
        <h1 className="text-2xl font-bold text-[var(--ink)]">{page.title}</h1>
        {page.subtitle ? <p className="text-sm text-[var(--ink-muted)]">{page.subtitle}</p> : null}
      </header>
      {page.blocks.map((b, i) => (
        <BlockView key={i} block={b} onAction={onAction} onNavigate={onNavigate} />
      ))}
    </div>
  );
}
