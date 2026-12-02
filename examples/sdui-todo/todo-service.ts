/**
 * The headless to-do service.
 *
 * This module IS the product. It ships no UI — it answers the three SDUI
 * endpoints as pure functions over data:
 *
 *   listPages(ctx)                → GET  /api/v1/pages
 *   getPage(pageId, ctx)          → GET  /api/v1/pages/{id}
 *   runAction(actionId, in, ctx)  → POST /api/v1/actions/{id}
 *
 * Everything it returns is validated `PageDocument` / `ActionResult` JSON. The
 * workspace renders it; no React, CSS, or HTML lives here. Actions are
 * idempotent-friendly (the caller supplies an Idempotency-Key at the BFF hop).
 */

import { PageDocument, PageRef, ActionResult, type Block } from "./blocks";
import { TodoNotFoundError } from "./todo-repository";
import type { CreateTodoInput, RepositoryResult, TodoRepository } from "./todo-repository";
import type { Todo, TodoPriority } from "./types";

export interface ServiceContext {
  email: string;
  repo: TodoRepository;
  /** Set when the live tasks API was unavailable and seed data is standing in. */
  notice?: string;
  /** Your registered slug: deep links to your own pages are `/svc/<slug>/<page id>`. */
  slug?: string;
}

const DEFAULT_SLUG = "sduitodo";

export const PAGES: PageRef[] = [
  { id: "today", title: "Today" },
  { id: "insights", title: "Insights" },
];

export function listPages(): PageRef[] {
  return PAGES;
}

/* --------------------------------------------------------------- helpers */

const PRIORITY_LABEL: Record<TodoPriority, string> = { high: "High", medium: "Medium", low: "Low" };

/**
 * Action ids are `<verb>--<task id>`. The workspace allows only letters,
 * digits, `-` and `_` in an action id (it becomes part of a URL path), so a
 * colon — `complete:t3` — would get the whole page refused.
 */
const ACTION_SEPARATOR = "--";

function actionFor(todo: Todo) {
  return todo.status === "done"
    ? { id: `reopen${ACTION_SEPARATOR}${todo.id}`, label: "Reopen", style: "secondary" as const }
    : { id: `complete${ACTION_SEPARATOR}${todo.id}`, label: "Complete", style: "primary" as const };
}

/** A detail page per task: not in the page list, reached from a list row's deep link. */
const TODO_PAGE_PREFIX = "todo-";

function pagePath(ctx: ServiceContext, pageId: string): string {
  return `/svc/${encodeURIComponent(ctx.slug ?? DEFAULT_SLUG)}/${encodeURIComponent(pageId)}`;
}

function describe(todo: Todo): string {
  const status = todo.status === "done" ? "Done" : `${PRIORITY_LABEL[todo.priority]} priority`;
  return [status, todo.project, todo.dueDate ? `Due ${todo.dueDate}` : null]
    .filter(Boolean)
    .join(" · ");
}

/** Each row links to the task's own page; its button stays beside the link. */
function todoList(ctx: ServiceContext, todos: Todo[]): Block {
  return {
    type: "list",
    items: todos.map((todo) => ({
      title: todo.title,
      body: describe(todo),
      deepLink: pagePath(ctx, `${TODO_PAGE_PREFIX}${todo.id}`),
      actions: [actionFor(todo)],
    })),
  };
}

/* ----------------------------------------------------------------- pages */

function todayPage(ctx: ServiceContext, todos: Todo[]): PageDocument {
  const open = todos.filter((t) => t.status === "open");
  const done = todos.filter((t) => t.status === "done");
  const dueSoon = open.filter((t) => t.dueDate === "2026-07-13" || t.dueDate === "2026-07-14");

  const blocks: Block[] = [
    {
      type: "text",
      md: `You have **${open.length}** open task${open.length === 1 ? "" : "s"}. Keep the migration moving.`,
    },
  ];

  if (ctx.notice) {
    blocks.push({
      type: "card",
      title: "Sample data",
      body: ctx.notice,
      icon: "inbox",
      accent: "warning",
    });
  }

  blocks.push(
    { type: "stat", label: "Open", value: String(open.length), emphasis: "strong" },
    {
      type: "stat",
      label: "Due soon",
      value: String(dueSoon.length),
      trend: dueSoon.length ? "up" : "flat",
    },
    { type: "stat", label: "Completed", value: String(done.length), trend: "up" },
    {
      type: "form",
      fields: [
        { name: "title", label: "New task", type: "text", required: true },
        { name: "priority", label: "Priority", type: "select", options: ["high", "medium", "low"] },
      ],
      submit: { id: "create", label: "Add task", style: "primary" },
    },
    { type: "heading", text: `Open (${open.length})`, level: 3 },
    open.length > 0 ? todoList(ctx, open) : { type: "text", md: "Nothing open — inbox zero." },
    { type: "heading", text: `Completed (${done.length})`, level: 3 },
    done.length > 0 ? todoList(ctx, done) : { type: "text", md: "No completed tasks yet." },
  );

  // `title` is the workspace's top bar; `subtitle` the line under it.
  return { blockVersion: "v1", title: "Today", subtitle: `Your to-dos, as ${ctx.email}`, blocks };
}

function insightsPage(_ctx: ServiceContext, todos: Todo[]): PageDocument {
  const open = todos.filter((t) => t.status === "open");
  const byProject = new Map<string, { open: number; done: number }>();
  todos.forEach((t) => {
    const key = t.project ?? "—";
    const row = byProject.get(key) ?? { open: 0, done: 0 };
    if (t.status === "done") row.done += 1;
    else row.open += 1;
    byProject.set(key, row);
  });

  const blocks: Block[] = [
    { type: "text", md: "Where the open work sits." },
    ...(["high", "medium", "low"] as const).map((p): Block => ({
      type: "stat",
      label: `${PRIORITY_LABEL[p]} priority open`,
      value: String(open.filter((t) => t.priority === p).length),
      ...(p === "high" ? { emphasis: "strong" as const } : {}),
    })),
    { type: "heading", text: "By project", level: 3 },
    {
      type: "table",
      columns: [
        { key: "project", label: "Project" },
        { key: "open", label: "Open" },
        { key: "done", label: "Done" },
      ],
      rows: [...byProject.entries()].map(([project, r]) => ({
        project,
        open: r.open,
        done: r.done,
      })),
    },
  ];

  return { blockVersion: "v1", title: "Insights", blocks };
}

function todoPage(ctx: ServiceContext, todo: Todo): PageDocument {
  return {
    blockVersion: "v1",
    title: todo.title,
    subtitle: describe(todo),
    blocks: [
      {
        type: "card",
        title: todo.title,
        body: describe(todo),
        icon: todo.status === "done" ? "check" : "clock",
        accent:
          todo.status === "done" ? "success" : todo.priority === "high" ? "danger" : "neutral",
        actions: [actionFor(todo)],
      },
      {
        type: "list",
        items: [{ title: "Back to Today", deepLink: pagePath(ctx, "today") }],
      },
    ],
  };
}

/* ---------------------------------------------------------------- getPage */

export async function getPage(pageId: string, ctx: ServiceContext): Promise<PageDocument> {
  const todos = await ctx.repo.list(ctx.email);
  let doc: PageDocument;
  if (pageId.startsWith(TODO_PAGE_PREFIX)) {
    // Scoped by the caller's own list: another identity's task is not found.
    const todo = todos.find((t) => t.id === pageId.slice(TODO_PAGE_PREFIX.length));
    if (!todo) throw new ServiceError("NOT_FOUND", "No such task.");
    doc = todoPage(ctx, todo);
  } else {
    doc = pageId === "insights" ? insightsPage(ctx, todos) : todayPage(ctx, todos);
  }
  // Validate before returning: the workspace refuses the whole page otherwise.
  return PageDocument.parse(doc);
}

/* -------------------------------------------------------------- runAction */

/** `actionId` encodes the verb and target: `complete--t3`, `reopen--t3`, `create`. */
export async function runAction(
  actionId: string,
  input: Record<string, string>,
  ctx: ServiceContext,
): Promise<ActionResult> {
  const at = actionId.indexOf(ACTION_SEPARATOR);
  const verb = at === -1 ? actionId : actionId.slice(0, at);
  const target = at === -1 ? undefined : actionId.slice(at + ACTION_SEPARATOR.length);

  if (verb === "create") {
    const title = (input.title ?? "").trim();
    if (title.length < 2) {
      // Surfaced to the shell as a user-safe validation message.
      throw new ServiceError("VALIDATION_ERROR", "Enter a task title (at least 2 characters).");
    }
    const created: CreateTodoInput = {
      title,
      priority: (input.priority as CreateTodoInput["priority"]) ?? "medium",
    };
    await ctx.repo.create(ctx.email, created);
    return ActionResult.parse({ ok: true, refresh: true, message: "Task added" });
  }

  if (verb === "complete" || verb === "reopen") {
    if (!target) throw new ServiceError("VALIDATION_ERROR", "Missing task id.");
    // `target` is a CLIENT-SUPPLIED id split out of the action id, so the
    // repository authorizes it against `ctx.email` before writing. A record
    // owned by someone else surfaces as NOT_FOUND — never "forbidden", which
    // would confirm the id exists to whoever guessed it.
    try {
      await ctx.repo.setStatus(ctx.email, target, verb === "complete" ? "done" : "open");
    } catch (error) {
      if (error instanceof TodoNotFoundError) {
        throw new ServiceError("NOT_FOUND", "No such task.");
      }
      throw error;
    }
    return ActionResult.parse({
      ok: true,
      refresh: true,
      message: verb === "complete" ? "Marked complete" : "Reopened",
    });
  }

  throw new ServiceError("NOT_FOUND", "Unknown action.");
}

export class ServiceError extends Error {
  constructor(
    readonly code: "VALIDATION_ERROR" | "NOT_FOUND" | "UNAUTHORIZED",
    message: string,
  ) {
    super(message);
    this.name = "ServiceError";
  }
}

/** Convenience for the demo harness: build a context from a resolved repo. */
export function contextFrom(email: string, resolved: RepositoryResult): ServiceContext {
  return { email, repo: resolved.repo, notice: resolved.notice };
}
