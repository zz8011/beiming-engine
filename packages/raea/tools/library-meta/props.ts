// A library component's props, read from its own source with the TypeScript parser: each member of its Props type
// (the type of its first parameter, or COMPONENTProps), its type as written, the default its destructuring gives it,
// and the doc comment above it. Members of an interface it extends, or of a type it intersects, count when they're
// in the same file. A default that's a constant of the file (`slant = SLANT`) is shown as that constant's value.
import ts from "../../sdk/shell/node_modules/typescript/lib/typescript.js";

export type Prop = { name: string; type: string; default?: string; says?: string; required?: boolean };

const flat = (s: string) => s.replace(/\s+/g, " ").trim();

export function readProps(src: string, component: string): Prop[] {
  const sf = ts.createSourceFile("index.tsx", src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const types = new Map<string, ts.InterfaceDeclaration | ts.TypeAliasDeclaration>();
  const consts = new Map<string, string>();
  let fn: ts.FunctionLikeDeclaration | undefined;
  // `const X: React.FC<XProps> = (...)`: the props' type is the annotation's argument
  let annotated: ts.TypeNode | undefined;
  for (const st of sf.statements) {
    if (ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st)) types.set(st.name.text, st);
    if (ts.isFunctionDeclaration(st) && st.name?.text === component) fn = st;
    if (ts.isVariableStatement(st))
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer) continue;
        const init = d.initializer;
        if (d.name.text === component && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
          fn = init;
          if (d.type && ts.isTypeReferenceNode(d.type)) annotated = d.type.typeArguments?.[0];
        }
        else if (ts.isStringLiteral(init) || ts.isNumericLiteral(init) || init.kind === ts.SyntaxKind.TrueKeyword || init.kind === ts.SyntaxKind.FalseKeyword || ts.isNoSubstitutionTemplateLiteral(init) || ts.isPrefixUnaryExpression(init))
          consts.set(d.name.text, init.getText(sf));
      }
  }
  // its props' type: the first parameter's, else COMPONENTProps
  const param = fn?.parameters[0];
  const typeNode: ts.TypeNode | undefined = param?.type ?? annotated;
  const props = new Map<string, Prop>();
  const seen = new Set<string>();
  const doc = (m: ts.Node) =>
    flat(
      ts
        .getJSDocCommentsAndTags(m)
        .map((j) => (typeof j.comment === "string" ? j.comment : (j.comment ?? []).map((c) => c.text).join("")))
        .join(" "),
    ) ||
    flat(
      (ts.getLeadingCommentRanges(sf.text, m.getFullStart()) ?? [])
        .map((r) => sf.text.slice(r.pos, r.end))
        .filter((c) => c.startsWith("//"))
        .map((c) => c.replace(/^\/\/\s?/, ""))
        .join(" "),
    );
  const members = (ms: readonly ts.TypeElement[]) => {
    for (const m of ms) {
      if (!ts.isPropertySignature(m) || !m.name) continue;
      const name = m.name.getText(sf).replace(/^["']|["']$/g, "");
      if (props.has(name)) continue;
      const says = doc(m);
      props.set(name, { name, type: m.type ? flat(m.type.getText(sf)) : "unknown", ...(says ? { says } : {}), ...(m.questionToken ? {} : { required: true }) });
    }
  };
  const walk = (t: ts.TypeNode | undefined) => {
    if (!t) return;
    if (ts.isTypeLiteralNode(t)) members(t.members);
    else if (ts.isIntersectionTypeNode(t)) t.types.forEach(walk);
    else if (ts.isParenthesizedTypeNode(t)) walk(t.type);
    else if (ts.isTypeReferenceNode(t)) {
      const name = t.typeName.getText(sf);
      // Partial<X>, Readonly<X> and the like: X's members
      if (t.typeArguments?.length && !types.has(name)) t.typeArguments.forEach(walk);
      else named(name);
    }
  };
  const named = (name: string) => {
    const d = types.get(name);
    if (!d || seen.has(name)) return;
    seen.add(name);
    if (ts.isInterfaceDeclaration(d)) {
      members(d.members);
      for (const h of d.heritageClauses ?? []) for (const e of h.types) named(e.expression.getText(sf));
    } else walk(d.type);
  };
  if (typeNode) walk(typeNode);
  else named(`${component}Props`);
  // defaults: the first parameter's destructuring, else `const { ... } = props` in the body
  let pattern = param && ts.isObjectBindingPattern(param.name) ? param.name : undefined;
  if (!pattern && param && ts.isIdentifier(param.name) && fn?.body) {
    const id = param.name.text;
    const find = (n: ts.Node): ts.ObjectBindingPattern | undefined =>
      ts.isVariableDeclaration(n) && ts.isObjectBindingPattern(n.name) && n.initializer && ts.isIdentifier(n.initializer) && n.initializer.text === id ? n.name : ts.forEachChild(n, find);
    pattern = find(fn.body);
  }
  for (const el of pattern?.elements ?? []) {
    const name = (el.propertyName ?? el.name).getText(sf);
    if (!el.initializer || !props.has(name)) continue;
    let d = flat(el.initializer.getText(sf));
    if (consts.has(d)) d = consts.get(d) as string;
    if (d.length > 160) d = `${d.slice(0, 157)}...`;
    props.get(name)!.default = d;
  }
  return [...props.values()];
}
