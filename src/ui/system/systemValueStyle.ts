export function systemValueStyle(
  property: string,
  value: unknown,
): string | undefined {
  const scalar =
    typeof value === "string" || typeof value === "number" ? String(value) : "";
  return scalar &&
    !/url\s*\(|image-set\s*\(|expression\s*\(/i.test(scalar) &&
    typeof CSS !== "undefined" &&
    CSS.supports(property, scalar)
    ? scalar
    : undefined;
}
