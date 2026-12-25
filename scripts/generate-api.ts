import openapiTS, { astToString } from "openapi-typescript";
import ts from "typescript";
import { METHODS, contract, reachable, type Node } from "./contract.ts";

const operations = (spec: Node) => Object.entries(spec.paths as Record<string, Node>)
  .flatMap(([path, item]) => Object.entries(item).filter(([method]) => METHODS.includes(method)).map(([method, operation]) => ({ path, method, operation: operation as Node })));

/** Response enums grow without a new API version: a value the client does not know yet still type-checks. Request enums stay exact. */
const openString = ts.factory.createIntersectionTypeNode([
  ts.factory.createKeywordTypeNode(ts.SyntaxKind.StringKeyword),
  ts.factory.createTypeLiteralNode([]),
]);

export async function generate(spec: Node): Promise<string> {
  const answers = reachable(spec, operations(spec).flatMap(({ operation }) => [operation.responses, operation["x-websocket"]]));
  const isAnswer = (path: string | undefined) => path !== undefined
    && (path.includes("/responses/") || answers.has(/^#\/components\/schemas\/[^/]+/.exec(path)?.[0] ?? ""));
  const nodes = await openapiTS(spec as never, {
    defaultNonNullable: false,
    transform(schema, options) {
      if (!Array.isArray(schema.enum) || !schema.enum.every(value => typeof value === "string") || !isAnswer(options.path)) return undefined;
      return ts.factory.createUnionTypeNode([...schema.enum.map(value => ts.factory.createLiteralTypeNode(ts.factory.createStringLiteral(value))), openString]);
    },
  });
  const routes: Record<string, { path: string; method: string; accept?: number[] }> = {};
  for (const { path, method, operation } of operations(spec)) {
    const id = operation.operationId;
    if (typeof id !== "string") throw new Error(`${method} ${path} has no operationId`);
    // A failure status whose body is no error envelope, as `/health`'s 503, is an answer.
    const accept = Object.entries(operation.responses as Record<string, Node>)
      .filter(([status, reply]) => Number(status) >= 400 && !("$ref" in reply) && JSON.stringify(reply.content ?? null) !== JSON.stringify({ "application/json": { schema: { $ref: "#/components/schemas/Error" } } }))
      .map(([status]) => Number(status));
    routes[id] = { path, method: method.toUpperCase(), ...(accept.length ? { accept } : {}) };
  }
  const table = Object.entries(routes).map(([id, route]) => `  ${id}: ${JSON.stringify(route)},`).join("\n");
  const types = nodes.filter(node => !((ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) && ["paths", "webhooks", "$defs"].includes(node.name.text)));
  return `${astToString(types)}\nexport const routes = {\n${table}\n} as const;\n`;
}

if (import.meta.main) {
  const output = await generate(await contract());
  const target = Bun.file(new URL("../src/generated/api.ts", import.meta.url));
  if (process.argv.includes("--check")) {
    if (!await target.exists() || await target.text() !== output) throw new Error("API types are stale. Run bun run api:generate.");
  } else {
    await Bun.write(target, output);
  }
}
