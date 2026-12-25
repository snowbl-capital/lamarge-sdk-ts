/**
 * The API's public contract. It imports no package: LaMarge's scripts/mirror-sdk.ts writes the
 * mirrors' copies with it, where none is installed.
 */
export type Node = Record<string, unknown>;
export const METHODS = ["get", "post", "put", "delete", "patch"];

export function reachable(spec: Node, roots: unknown[]): Set<string> {
  const components = spec.components as Record<string, Record<string, unknown>>;
  const reached = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        if (key === "$ref" && typeof child === "string" && !reached.has(child)) {
          reached.add(child);
          const [, , group, name] = child.split("/");
          visit(components[group as string]?.[name as string]);
        } else visit(child);
      }
    }
  };
  roots.forEach(visit);
  return reached;
}

/** The public contract: operations hidden from the docs (`x-excluded`) and the components only they
 * reach stay out of the package and its declarations. */
export function publicSpec(spec: Node): Node {
  const paths: Record<string, Node> = {};
  for (const [path, item] of Object.entries(spec.paths as Record<string, Node>)) {
    const kept = Object.fromEntries(Object.entries(item).filter(([method, operation]) => !METHODS.includes(method) || !(operation as Node)["x-excluded"]));
    if (Object.keys(kept).some(method => METHODS.includes(method))) paths[path] = kept;
  }
  const reached = reachable(spec, [paths, spec.security]);
  const components = spec.components as Record<string, Record<string, unknown>>;
  const pruned = Object.fromEntries(Object.entries(components).map(([group, entries]) => [group,
    group === "securitySchemes" ? entries : Object.fromEntries(Object.entries(entries).filter(([name]) => reached.has(`#/components/${group}/${name}`)))]));
  return { ...spec, paths, components: pruned };
}

/** From LaMarge's OpenAPI file in its repository, or in the mirror from the copy of its release (JSON parses as YAML). */
export async function contract(): Promise<Node> {
  for (const path of ["../../docs/api/api-reference/openapi.yaml", "../tests/vectors/openapi.json"]) {
    const file = Bun.file(new URL(path, import.meta.url));
    if (await file.exists()) return publicSpec(Bun.YAML.parse(await file.text()) as Node);
  }
  throw new Error("Neither LaMarge's OpenAPI file nor the mirror's copy of it is here.");
}
