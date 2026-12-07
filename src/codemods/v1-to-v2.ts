/**
 * jscodeshift transform: winston-datadog 1.x -> 2.x.
 *
 *   npx jscodeshift@17 --extensions=js,cjs,mjs,ts,tsx -t node_modules/winston-datadog/dist/codemods/v1-to-v2.cjs src/
 *
 * Options:
 *   --target=events  (default) keep 1.x behaviour by moving to `DatadogEventTransport`
 *   --target=logs    move to the new `DatadogTransport` (Datadog Logs); event-only settings get TODOs
 *   --winston=false  do not rewrite `new winston.Logger(...)` to `winston.createLogger(...)`
 *
 * Anything that cannot be migrated mechanically gets a `// TODO(winston-datadog v2): ...` comment.
 */
import type { API, ASTPath, Collection, FileInfo, JSCodeshift, Options } from 'jscodeshift';

// biome-ignore lint/suspicious/noExplicitAny: jscodeshift AST nodes are loosely typed across parsers
type Node = any;

export const parser = 'tsx';

const PKG = 'winston-datadog';
const TODO = 'TODO(winston-datadog v2):';
const V2_EXPORTS = new Set([
  'DatadogTransport',
  'DatadogEventTransport',
  'DEFAULT_STATUS_MAP',
  'DEFAULT_ALERT_TYPE_MAP',
]);
const LISTENER_METHODS = new Set([
  'on',
  'once',
  'addListener',
  'prependListener',
  'prependOnceListener',
  'off',
  'removeListener',
]);

/** v1 `transport.options.*` keys -> v2 `transport.defaults.*` keys (events target). */
const OPTION_KEYS: Record<string, string | null> = {
  title: 'title',
  priority: 'priority',
  host: 'host',
  tags: 'tags',
  aggregation_key: 'aggregationKey',
  source_type_name: 'sourceTypeName',
  date_happened: null,
  alert_type: null,
};

export default function transformer(file: FileInfo, api: API, options: Options): string | null {
  const j = api.jscodeshift;
  const root = j(file.source);
  const target: 'events' | 'logs' = options.target === 'logs' ? 'logs' : 'events';
  const newClass = target === 'logs' ? 'DatadogTransport' : 'DatadogEventTransport';
  const ctx = new Context(j, root, target, detectQuote(file.source));

  const localNames = migrateImports(ctx, newClass);
  if (localNames.size > 0) {
    migrateConstructors(ctx, localNames);
    migrateInstanceMembers(ctx);
    migrateStatics(ctx, localNames);
    migrateResultListeners(ctx);
    renameIdentifiers(ctx, localNames, newClass);
  }
  if (options.winston !== false && options.winston !== 'false') migrateWinstonLogger(ctx);

  return ctx.changed ? root.toSource({ quote: ctx.quote }) : null;
}

class Context {
  changed = false;
  /** Printed expressions holding a v1 transport instance, e.g. `dd`, `this.transport`. */
  readonly instances = new Set<string>();
  /** Printed logger expression -> instance expression, from `instance.receiveResults(logger)`. */
  readonly resultLoggers = new Map<string, string>();

  constructor(
    readonly j: JSCodeshift,
    readonly root: Collection,
    readonly target: 'events' | 'logs',
    readonly quote: 'single' | 'double',
  ) {}

  print(node: Node): string {
    return this.j(node).toSource().trim();
  }

  todo(path: ASTPath<Node>, message: string): void {
    let p: ASTPath<Node> | null = path;
    while (p && !(this.j.Statement.check(p.node) && !this.j.BlockStatement.check(p.node))) p = p.parent;
    const stmt = p?.node ?? path.node;
    const text = ` ${TODO} ${message}`;
    stmt.comments ??= [];
    if (!stmt.comments.some((c: Node) => c.value === text)) {
      stmt.comments.push(this.j.commentLine(text, true, false));
      this.changed = true;
    }
  }
}

function detectQuote(source: string): 'single' | 'double' {
  const m = source.match(/(['"])winston-datadog\1/);
  return m?.[1] === '"' ? 'double' : 'single';
}

const isPkgRequire = (j: JSCodeshift, node: Node): boolean =>
  j.CallExpression.check(node) &&
  j.Identifier.check(node.callee) &&
  node.callee.name === 'require' &&
  node.arguments.length === 1 &&
  isStringLiteral(node.arguments[0], PKG);

function isStringLiteral(node: Node, value?: string): boolean {
  const ok = node && (node.type === 'StringLiteral' || (node.type === 'Literal' && typeof node.value === 'string'));
  return Boolean(ok && (value === undefined || node.value === value));
}

const propName = (node: Node): string | undefined =>
  node?.type === 'Identifier' ? node.name : isStringLiteral(node) ? node.value : undefined;

/** Rewrite every way of importing the 1.x default export. Returns the local binding names. */
function migrateImports(ctx: Context, newClass: string): Set<string> {
  const { j, root } = ctx;
  const names = new Set<string>();

  root.find(j.ImportDeclaration, { source: { value: PKG } }).forEach((path) => {
    const specs = path.node.specifiers ?? [];
    const legacy = specs.filter(
      (s: Node) => s.type === 'ImportDefaultSpecifier' || s.type === 'ImportNamespaceSpecifier',
    );
    if (legacy.length === 0) return;
    for (const s of legacy) names.add((s.local as Node).name);
    const rest = specs.filter((s: Node) => !legacy.includes(s));
    const hasNew = rest.some((s: Node) => s.type === 'ImportSpecifier' && propName(s.imported) === newClass);
    path.node.specifiers = hasNew ? rest : [j.importSpecifier(j.identifier(newClass), j.identifier(newClass)), ...rest];
    ctx.changed = true;
  });

  // TypeScript: import X = require('winston-datadog')
  root.find(j.TSImportEqualsDeclaration).forEach((path) => {
    const ref = path.node.moduleReference as Node;
    if (ref.type !== 'TSExternalModuleReference' || ref.expression.value !== PKG) return;
    names.add((path.node.id as Node).name);
    j(path).replaceWith(
      j.importDeclaration([j.importSpecifier(j.identifier(newClass), j.identifier(newClass))], j.stringLiteral(PKG)),
    );
    ctx.changed = true;
  });

  // const X = require('winston-datadog')
  root.find(j.VariableDeclarator).forEach((path) => {
    if (!isPkgRequire(j, path.node.init) || path.node.id.type !== 'Identifier') return;
    names.add(path.node.id.name);
    const prop = j.objectProperty(j.identifier(newClass), j.identifier(newClass));
    prop.shorthand = true;
    path.node.id = j.objectPattern([prop]);
    ctx.changed = true;
  });

  // X = require('winston-datadog')  (binding declared elsewhere)
  root.find(j.AssignmentExpression).forEach((path) => {
    const { left, right } = path.node as Node;
    if (!isPkgRequire(j, right) || left.type !== 'Identifier') return;
    names.add(left.name);
    path.node.right = j.memberExpression(
      j.callExpression(j.identifier('require'), [j.stringLiteral(PKG)]),
      j.identifier(newClass),
    );
    ctx.changed = true;
  });

  // Any other require('winston-datadog'): `new (require('winston-datadog'))()`, re-exports, ...
  root.find(j.CallExpression).forEach((path) => {
    if (!isPkgRequire(j, path.node)) return;
    const parent = path.parent.node;
    if (j.VariableDeclarator.check(parent) && parent.id.type === 'ObjectPattern') return;
    if (j.MemberExpression.check(parent) && parent.object === path.node) {
      if (!V2_EXPORTS.has(propName(parent.property) ?? '')) {
        ctx.todo(path, 'this accessed a 1.x static; v2 exports { DatadogTransport, DatadogEventTransport }.');
      }
      return;
    }
    const fresh = j.callExpression(j.identifier('require'), [j.stringLiteral(PKG)]);
    j(path).replaceWith(j.memberExpression(fresh, j.identifier(newClass)));
    ctx.changed = true;
  });

  root.find(j.ImportExpression ?? j.CallExpression).forEach((path) => {
    const n = path.node as Node;
    const src = n.type === 'ImportExpression' ? n.source : n.callee?.type === 'Import' ? n.arguments[0] : null;
    if (isStringLiteral(src, PKG)) {
      ctx.todo(path, `dynamic import: use the named export \`${newClass}\` instead of \`.default\`.`);
    }
  });

  return names;
}

function migrateConstructors(ctx: Context, names: Set<string>): void {
  const { j, root } = ctx;
  root.find(j.NewExpression).forEach((path) => {
    const callee = path.node.callee as Node;
    if (!(callee.type === 'Identifier' && names.has(callee.name))) return;

    const [arg] = path.node.arguments as Node[];
    if (arg) {
      const replacement = migrateCredentials(ctx, path, arg);
      if (replacement) path.node.arguments = [replacement];
    }

    const parent = path.parent.node;
    if (j.VariableDeclarator.check(parent) && parent.id.type === 'Identifier') {
      ctx.instances.add(parent.id.name);
    } else if (j.AssignmentExpression.check(parent)) {
      ctx.instances.add(ctx.print(parent.left));
    } else if ((parent.type === 'ClassProperty' || parent.type === 'PropertyDefinition') && !parent.computed) {
      ctx.instances.add(`this.${propName(parent.key)}`);
    }
    ctx.changed = true;
  });
}

/** `{ api_key, app_key }` -> `{ apiKey, appKey }`. Returns a replacement node, or null when edited in place. */
function migrateCredentials(ctx: Context, path: ASTPath<Node>, arg: Node): Node | null {
  const { j } = ctx;
  if (arg.type === 'ObjectExpression') {
    arg.properties = arg.properties.filter((p: Node) => {
      const key = propName(p.key);
      if (key !== 'api_key' && key !== 'app_key') {
        if (p.type !== 'SpreadElement')
          ctx.todo(path, `unknown 1.x credential \`${key}\` was sent as a query parameter; remove it.`);
        return true;
      }
      if (key === 'app_key' && ctx.target === 'logs') return false; // not used by the Logs intake
      const value = p.shorthand ? j.identifier(key) : p.value;
      const next = j.objectProperty(j.identifier(key === 'api_key' ? 'apiKey' : 'appKey'), value);
      Object.assign(p, next, { shorthand: false });
      return true;
    });
    return null;
  }
  if (arg.type === 'Identifier' || arg.type === 'MemberExpression') {
    const props = [j.objectProperty(j.identifier('apiKey'), j.memberExpression(arg, j.identifier('api_key')))];
    if (ctx.target === 'events') {
      props.push(j.objectProperty(j.identifier('appKey'), j.memberExpression(arg, j.identifier('app_key'))));
    }
    return j.objectExpression(props);
  }
  ctx.todo(path, 'constructor now takes { apiKey, appKey?, site?, ... } instead of { api_key, app_key }.');
  return null;
}

function migrateInstanceMembers(ctx: Context): void {
  const { j, root, target } = ctx;
  if (ctx.instances.size === 0) return;

  root.find(j.MemberExpression).forEach((path) => {
    const node = path.node as Node;
    if (node.computed || !ctx.instances.has(ctx.print(node.object))) return;
    const name = propName(node.property);
    const parent = path.parent.node;
    const isCallee = j.CallExpression.check(parent) && parent.callee === node;
    const rename = (to: string) => {
      node.property = j.identifier(to);
      ctx.changed = true;
    };

    switch (name) {
      case 'receiveResults': {
        if (!isCallee) break;
        const instance = ctx.print(node.object);
        const [loggerArg] = parent.arguments;
        if (loggerArg) ctx.resultLoggers.set(ctx.print(loggerArg), instance);
        const stmt = path.parent.parent;
        if (j.ExpressionStatement.check(stmt.node)) {
          j(stmt).remove();
          ctx.changed = true;
        } else {
          ctx.todo(path, `receiveResults() was removed; listen with \`${instance}.on('result', fn)\`.`);
        }
        break;
      }
      case 'stopResults':
        if (!isCallee) break;
        rename('removeAllListeners');
        parent.arguments = [j.stringLiteral('result')];
        break;
      case 'resetOptions':
        if (target === 'events') rename('resetDefaults');
        else ctx.todo(path, 'resetOptions() has no equivalent on DatadogTransport.');
        break;
      case 'options':
        migrateOptionsAccess(ctx, path);
        break;
      case 'loglevels':
        if (target === 'events') rename('levelMap');
        else ctx.todo(path, 'loglevels -> pass `statusMap` (winston level -> Datadog log status) to the constructor.');
        break;
      case 'useTextAsTitle':
        if (target === 'logs') ctx.todo(path, 'useTextAsTitle only exists on DatadogEventTransport.');
        break;
      case 'log':
        if (isCallee)
          ctx.todo(
            path,
            'transport.log() now takes (info, next) like any winston 3 transport; log through the logger.',
          );
        break;
      case 'requestOptions':
      case 'request':
      case 'attachResults':
      case 'logger':
      case 'Options':
        ctx.todo(path, `\`${name}\` was removed in v2.`);
        break;
    }
  });
}

function migrateOptionsAccess(ctx: Context, path: ASTPath<Node>): void {
  const { j } = ctx;
  if (ctx.target === 'logs') {
    ctx.todo(
      path,
      'per-event options do not apply to logs; pass `tags`, `hostname`, `service` to the DatadogTransport constructor.',
    );
    return;
  }
  const node = path.node as Node;
  node.property = j.identifier('defaults');
  ctx.changed = true;

  const parent = path.parent.node;
  // instance.options.<key>
  if (j.MemberExpression.check(parent) && parent.object === node && !parent.computed) {
    const key = propName(parent.property) ?? '';
    const mapped = OPTION_KEYS[key];
    if (mapped) parent.property = j.identifier(mapped);
    else if (mapped === null) {
      ctx.todo(
        path,
        key === 'alert_type'
          ? 'alert_type is derived from the level; use `levelMap`.'
          : `${key} is set automatically now.`,
      );
    }
    return;
  }
  // instance.options = { ... }
  if (j.AssignmentExpression.check(parent) && parent.left === node && parent.right.type === 'ObjectExpression') {
    for (const p of parent.right.properties as Node[]) {
      const mapped = OPTION_KEYS[propName(p.key) ?? ''];
      if (mapped) p.key = j.identifier(mapped);
    }
    ctx.todo(
      path,
      '`defaults` must be a complete object (title, priority, host, tags); prefer mutating single fields.',
    );
  }
}

function migrateStatics(ctx: Context, names: Set<string>): void {
  const { j, root } = ctx;
  root.find(j.MemberExpression).forEach((path) => {
    const obj = path.node.object as Node;
    if (!(obj.type === 'Identifier' && names.has(obj.name))) return;
    const prop = propName(path.node.property);
    if (prop === 'prototype') {
      ctx.todo(
        path,
        'prototype overrides (Options, loglevels) were removed; pass `defaults` / `levelMap` to the constructor.',
      );
    } else if (prop === 'API_ENDPOINT' || prop === 'API_VERSION') {
      ctx.todo(path, `${prop} was removed; use the \`site\` or \`apiUrl\`/\`intakeUrl\` options.`);
    }
  });
}

function migrateResultListeners(ctx: Context): void {
  const { j, root } = ctx;
  root.find(j.CallExpression).forEach((path) => {
    const callee = path.node.callee as Node;
    const [eventArg] = path.node.arguments as Node[];
    if (!(callee.type === 'MemberExpression' && LISTENER_METHODS.has(propName(callee.property) ?? ''))) return;
    if (!isStringLiteral(eventArg, 'DatadogResult')) return;

    const emitter = ctx.print(callee.object);
    const instance = ctx.resultLoggers.get(emitter) ?? (ctx.instances.size === 1 ? [...ctx.instances][0] : undefined);
    if (!instance) {
      ctx.todo(path, "'DatadogResult' is no longer emitted on the logger; use transport.on('result', fn).");
      return;
    }
    callee.object = j.template.expression([instance]);
    path.node.arguments[0] = j.stringLiteral('result');
    ctx.changed = true;
  });
}

/** Rename references to the old local binding (values and TS types) to the v2 class name. */
function renameIdentifiers(ctx: Context, names: Set<string>, newClass: string): void {
  const { j, root } = ctx;
  const programScope = root.find(j.Program).paths()[0]?.scope;
  for (const name of names) {
    if (name === newClass) continue;
    root.find(j.Identifier, { name }).forEach((path) => {
      // Leave locals that shadow the import (a parameter or variable with the same name) alone.
      const declaredIn = path.scope?.lookup(name);
      if (declaredIn && programScope && declaredIn !== programScope) return;
      const parent = path.parent.node;
      if (
        (j.MemberExpression.check(parent) || parent.type === 'OptionalMemberExpression') &&
        parent.property === path.node &&
        !parent.computed
      )
        return;
      if (
        (j.Property.check(parent) || parent.type === 'ObjectProperty' || parent.type === 'ClassProperty') &&
        parent.key === path.node &&
        !parent.computed
      ) {
        if (parent.shorthand && parent.value === path.node) {
          parent.shorthand = false;
          parent.value = j.identifier(newClass);
        }
        return;
      }
      path.node.name = newClass;
      ctx.changed = true;
    });
  }
}

/** winston 3 removed `new winston.Logger()`; v2 requires winston 3. */
function migrateWinstonLogger(ctx: Context): void {
  const { j, root } = ctx;
  const winstonNames = new Set<string>();
  root.find(j.ImportDeclaration, { source: { value: 'winston' } }).forEach((path) => {
    for (const s of path.node.specifiers ?? []) {
      if (s.type === 'ImportDefaultSpecifier' || s.type === 'ImportNamespaceSpecifier')
        winstonNames.add((s.local as Node).name);
    }
  });
  root.find(j.VariableDeclarator).forEach((path) => {
    const init = path.node.init as Node;
    if (
      path.node.id.type === 'Identifier' &&
      j.CallExpression.check(init) &&
      (init.callee as Node).name === 'require' &&
      isStringLiteral(init.arguments[0], 'winston')
    ) {
      winstonNames.add(path.node.id.name);
    }
  });
  if (winstonNames.size === 0) return;

  root.find(j.NewExpression).forEach((path) => {
    const callee = path.node.callee as Node;
    if (
      j.MemberExpression.check(callee) &&
      (callee.object as Node).type === 'Identifier' &&
      winstonNames.has((callee.object as Node).name) &&
      propName(callee.property) === 'Logger'
    ) {
      j(path).replaceWith(
        j.callExpression(j.memberExpression(callee.object, j.identifier('createLogger')), path.node.arguments),
      );
      ctx.changed = true;
    }
  });
}
