type ClassValue = string | false | null | undefined;

export function cx(...classes: readonly ClassValue[]): string {
  return classes.filter(isClassName).join(" ");
}

function isClassName(value: ClassValue): value is string {
  return typeof value === "string" && value.length > 0;
}
